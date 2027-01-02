import { shapefileProjection } from '../../domain/geo/crs/shapefile';
import {
  parseCRS,
  parseCRSMetadata,
  equalsCRS,
  CRSError,
  type CRS,
} from '../../domain/geo/crs/crs';
import type { VectorDataset } from '../../domain/data/dataset';
import { validateVectorDataset } from '../../domain/data/validate';
import {
  assertImportInputBytes,
  resolveImportResourceLimits,
  type ImportResourceLimits,
} from '../../shared/import-resource-limits';
import type { ZipExtractionLimits } from '../../domain/source/shapefile-archive';
import type { DataAdapters } from '../../domain/data/adapters';
import {
  geoJSONStorageCRS,
  layerToGeoJSON,
  stageGeoJSON,
  type StageOptions,
  type StagedVector,
} from './geojson';

/** Budgets apply to the complete logical source, including companion files. */
export interface DecodeVectorOptions extends StageOptions {
  format?: string;
  encoding?: string;
  signal?: AbortSignal;
  zipLimits?: ZipExtractionLimits;
  resourceLimits?: Partial<ImportResourceLimits>;
}

/** Native export formats share cancellation and encoding controls. */
export interface WriteVectorOptions {
  format: string;
  encoding?: string;
  signal?: AbortSignal;
}

export interface ExportVectorOptions extends WriteVectorOptions {
  adapters?: DataAdapters;
}

/** Represents one independent physical output, including zipped components. */
export interface VectorFile {
  name: string;
  content: Uint8Array;
}

type Content = string | Uint8Array;
type FileSet = Map<string, { filename: string; content: Content }>;

function fileExtension(name: string): string {
  return /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? '';
}

function readText(content: Content): string {
  return typeof content === 'string'
    ? content
    : new TextDecoder('utf-8', { fatal: true }).decode(content);
}

async function readFiles(files: readonly File[], options: DecodeVectorOptions): Promise<FileSet> {
  if (!files.length) throw new RangeError('No input files');
  const limits = resolveImportResourceLimits(options.resourceLimits);
  let bytes = 0;
  for (const file of files) {
    bytes += file.size;
    assertImportInputBytes(bytes, limits.maxInputBytes);
  }
  const entries: FileSet = new Map();
  const add = (filename: string, content: Content) => {
    const name = filename.split(/[\\/]/).pop();
    if (!name || name === '.' || name === '..' || entries.has(name.toLowerCase()))
      throw new Error(`Duplicate or invalid filename: ${filename}`);
    entries.set(name.toLowerCase(), { filename: name, content });
  };
  let expanded = 0;
  for (const file of files) {
    options.signal?.throwIfAborted();
    if (fileExtension(file.name) === 'zip') {
      const { extractShapefileArchive, resolveZipLimits, assertCompressedZipSize } = await import(
        '../../domain/source/shapefile-archive'
      );
      const zip = resolveZipLimits(options.zipLimits);
      assertCompressedZipSize(file.size, zip);
      const available = Math.min(zip.maxBytes, limits.maxInputBytes) - expanded;
      const result = await extractShapefileArchive(
        new Uint8Array(await file.arrayBuffer()),
        shapefileProjection,
        { ...zip, maxBytes: available },
      );
      for (const [name, content] of Object.entries(result)) {
        add(name, content);
        expanded +=
          typeof content === 'string'
            ? new TextEncoder().encode(content).length
            : content.byteLength;
      }
      continue;
    }
    add(file.name, new Uint8Array(await file.arrayBuffer()));
    expanded += file.size;
    assertImportInputBytes(expanded, limits.maxInputBytes);
  }
  return entries;
}

function groupFiles(entries: FileSet, format?: string) {
  const groups: Array<{ filename: string; format: string; files: FileSet }> = [];
  for (const [path, entry] of entries) {
    const ext = fileExtension(path);
    if (['dbf', 'shx', 'prj', 'cpg'].includes(ext) && entries.has(path.replace(/\.[^.]+$/, '.shp')))
      continue;
    if (['shx', 'prj', 'cpg'].includes(ext))
      throw new RangeError(`No companion SHP for ${entry.filename}`);
    const files: FileSet = new Map();
    let type = format?.toLowerCase() ?? ext;
    if (type === 'arrows') type = 'arrow';
    if (ext === 'shp' || type === 'shapefile' || type === 'zip') {
      if (ext !== 'shp') throw new RangeError('Expected SHP input');
      type = 'shapefile';
      for (const key of ['shp', 'shx', 'dbf', 'prj', 'cpg']) {
        const companion = entries.get(path.replace(/\.shp$/, '.' + key));
        if (companion)
          files.set(key, {
            filename: companion.filename,
            content:
              key === 'prj' || key === 'cpg'
                ? readText(companion.content).trim()
                : companion.content,
          });
      }
    } else {
      const key = vendorType(type);
      files.set(key, {
        filename: entry.filename,
        content:
          key === 'json' || key === 'kml' || key === 'svg'
            ? readText(entry.content)
            : entry.content,
      });
    }
    groups.push({ filename: entry.filename, format: type, files });
  }
  if (!groups.length) throw new RangeError('No primary input file');
  return groups;
}

function vendorType(format: string): string {
  switch (format) {
    case 'geojson':
    case 'topojson':
    case 'json':
      return 'json';
    case 'csv':
    case 'tsv':
    case 'txt':
    case 'dsv':
      return 'text';
    case 'flatgeobuf':
    case 'fgb':
      return 'fgb';
    case 'gpkg':
    case 'geopackage':
      return 'gpkg';
    case 'dbf':
    case 'kml':
    case 'svg':
    case 'msx':
    case 'arrow':
    case 'feather':
    case 'geoarrow':
    case 'parquet':
    case 'geoparquet':
      return format;
    default:
      throw new TypeError(`Unsupported vector format: ${format}`);
  }
}

function storageCRS(
  explicit: CRS | undefined,
  declared: CRS | undefined,
  format: string,
): CRS | undefined {
  if (
    explicit &&
    declared &&
    !equalsCRS(explicit, declared) &&
    !(explicit.type === 'unknown' && declared.type === 'unknown')
  )
    throw new CRSError('CRS_MISMATCH', 'Conflicting declared CRS');
  if (explicit || declared) return explicit ?? declared;
  if (['geojson', 'topojson', 'json', 'kml'].includes(format)) return parseCRS(4326);
  return undefined;
}

export async function decodeVectorFiles(
  files: readonly File[],
  options: DecodeVectorOptions,
): Promise<StagedVector[]> {
  const entries = await readFiles(files, options);
  const result: StagedVector[] = [];
  let index = 0;
  for (const group of groupFiles(entries, options.format)) {
    options.signal?.throwIfAborted();
    const stageOptions = {
      ...options,
      layerId: index ? `${options.layerId}:${index}` : options.layerId,
      name: group.filename.replace(/\.[^.]+$/, '') || options.name,
    };
    const { format } = group;
    const entry = group.files.values().next().value;
    if (!entry) throw new Error('Missing input');
    if (format === 'geojson' || format === 'json') {
      const value: unknown = JSON.parse(readText(entry.content));
      if (
        format === 'geojson' ||
        !value ||
        typeof value !== 'object' ||
        !('type' in value) ||
        value.type !== 'Topology'
      ) {
        const crs = storageCRS(options.crs, geoJSONStorageCRS(value), format);
        const staged = stageGeoJSON(value, { ...stageOptions, crs });
        result.push(staged);
        index += staged.layers.length;
        continue;
      }
    }
    if (!options.adapters) throw new Error('Install a file codec');
    const codec = await options.adapters.codecs();
    const datasets = await codec.read(group.files, format, options.encoding, options.signal);
    for (const dataset of datasets) {
      options.signal?.throwIfAborted();
      const info = dataset.info;
      const wkt = group.files.get('prj')?.content ?? info?.prj ?? info?.wkt1;
      const declared = parseCRSMetadata({
        prj: typeof wkt === 'string' ? shapefileProjection(wkt).crs : wkt,
        crs_string: info?.crs_string,
        crs_unknown: info?.crs_unknown,
      });
      let reference = declared;
      if (format === 'topojson' || format === 'json') {
        const value: unknown = JSON.parse(readText(entry.content));
        reference = geoJSONStorageCRS(value, declared);
      }
      const crs = storageCRS(options.crs, reference, format);
      const staged: StagedVector = codec.stage(dataset, {
        ...stageOptions,
        format: format === 'json' ? 'topojson' : format,
        layerId: index ? `${options.layerId}:${index}` : options.layerId,
      });
      if (crs) staged.crs = crs;
      if (format === 'shapefile' || format === 'topojson' || format === 'json')
        staged.splitContacts = true;
      if (info && 'geopackage' in info)
        staged.metadata = { geopackage: structuredClone(info.geopackage) };
      result.push(staged);
      index += staged.layers.length;
    }
  }
  options.signal?.throwIfAborted();
  return result;
}

function validName(name: string): string {
  const safe = name.replace(/[\\/\x00-\x1f]/g, '_').trim();
  if (!safe || safe === '.' || safe === '..') throw new RangeError('Invalid export filename');
  return safe;
}

export async function exportVectorFiles(
  dataset: VectorDataset,
  options: ExportVectorOptions,
): Promise<VectorFile[]> {
  const { signal } = options;
  signal?.throwIfAborted();
  validateVectorDataset(dataset);
  const format = options.format.toLowerCase();
  if (format === 'geojson') {
    const encoder = new TextEncoder();
    return dataset.layers.map((layer) => ({
      name: `${validName(layer.name)}.geojson`,
      content: encoder.encode(
        JSON.stringify(layerToGeoJSON(layer, dataset.arcs, dataset.info.crs)),
      ),
    }));
  }
  if (!options.adapters) throw new Error('Install a file codec');
  const codec = await options.adapters.codecs();
  const output = await codec.write(dataset, format, options.encoding);
  signal?.throwIfAborted();
  if (format !== 'shapefile') {
    const names = new Set<string>();
    for (const file of output) {
      file.name = validName(file.name);
      if (names.has(file.name.toLowerCase())) throw new RangeError('Duplicate output file');
      names.add(file.name.toLowerCase());
    }
    return output;
  }
  const { zipSync } = await import('fflate');
  const entries: Record<string, Uint8Array> = {};
  for (const file of output) {
    const name = validName(file.name);
    if (Object.hasOwn(entries, name)) throw new Error('Duplicate shapefile component');
    entries[name] = file.content;
  }
  signal?.throwIfAborted();
  return [{ name: `${validName(dataset.name)}.zip`, content: zipSync(entries) }];
}
