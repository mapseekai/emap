import type { GeoPackagePluginOptions } from '../../../integrations/geopackage/types';
import type { VectorDataset } from '../../../domain/data/dataset';
import { parseCRS, type CRS } from '../../../domain/geo/crs/crs';
import type {
  DecodeVectorOptions,
  VectorFile,
  WriteVectorOptions,
} from '../../../engine/data/formats';
import { geoJSONStorageCRS } from '../../../engine/data/geojson';
import { buildVectorDataset, stageGeoJSON } from '../../../engine/data/vector';
import { createDataAdapters, defaultDataAdapters } from './adapters';

export { vectorFormatPlugin, type VectorFormat } from './format';
export { layerToGeoJSON } from '../../../engine/data/geojson';
export type { VectorFile } from '../../../engine/data/formats';
export type { ImportResourceLimits } from '../../../shared/import-resource-limits';
export type { ZipExtractionLimits } from '../../../domain/source/shapefile-archive';
export type { WriteVectorOptions };
export type {
  VectorDataset,
  DataLayer,
  ArcCollection,
  FieldSchema,
  FeatureId,
} from '../../../domain/data/dataset';

/** Private exchange identity. Files sharing a logical source can include companion components. */
export interface ReadVectorOptions
  extends Omit<DecodeVectorOptions, 'adapters' | 'name' | 'sourceId' | 'layerId' | 'crs'> {
  id: string;
  sourceId?: string;
  layerId?: string;
  name?: string;
  crs?: CRS | string | number;
  geoPackageWasmUrl?: string;
  geoPackage?: Pick<
    GeoPackagePluginOptions,
    'sourceCrs' | 'targetCrs' | 'layers' | 'limits' | 'workerUrl' | 'onProgress'
  >;
}

function inputExtension(input: string | Uint8Array | ArrayBuffer, format?: string): string {
  if (typeof input === 'string') return format ?? 'json';
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const head = new TextDecoder().decode(bytes.subarray(0, 16));
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4) return 'zip';
  if (format) return format;
  if (head.startsWith('SQLite format 3') && bytes[15] === 0) return 'gpkg';
  if (head.startsWith('ARROW1')) return 'arrow';
  if (head.startsWith('PAR1')) return 'parquet';
  if (head.startsWith('fgb')) return 'fgb';
  if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0x27 && bytes[3] === 0x0a) return 'shp';
  return 'json';
}

/** Returns a detached dataset without mounting a workspace or allocating publication revisions. */
export async function readVector(
  input: unknown,
  options: ReadVectorOptions,
): Promise<VectorDataset> {
  const {
    id,
    sourceId = id,
    layerId = id,
    name = sourceId,
    signal,
    geoPackageWasmUrl,
    geoPackage,
  } = options;
  signal?.throwIfAborted();
  const adapters =
    geoPackageWasmUrl || geoPackage
      ? createDataAdapters({ geoPackageWasmUrl, geoPackage })
      : defaultDataAdapters;
  const crs: CRS | undefined = options.crs === undefined ? undefined : parseCRS(options.crs);
  const stage = { ...options, sourceId, layerId, name, adapters, crs };
  let staged;
  if (
    Array.isArray(input) ||
    input instanceof File ||
    typeof input === 'string' ||
    input instanceof Uint8Array ||
    input instanceof ArrayBuffer
  ) {
    const files = Array.isArray(input)
      ? input
      : input instanceof File
        ? [input]
        : [
            new File(
              [input instanceof Uint8Array ? new Uint8Array(input) : input],
              name + '.' + inputExtension(input, options.format),
            ),
          ];
    if (!files.every((file: unknown): file is File => file instanceof File))
      throw new TypeError('Expected file inputs');
    const { decodeVectorFiles } = await import('../../../engine/data/formats');
    staged = await decodeVectorFiles(files, stage);
  } else {
    if (
      input &&
      typeof input === 'object' &&
      'type' in input &&
      input.type === 'Topology' &&
      (!options.format || ['topojson', 'json'].includes(options.format.toLowerCase()))
    ) {
      return readVector(JSON.stringify(input), { ...options, format: 'topojson' });
    }
    if (options.format && !['json', 'geojson'].includes(options.format.toLowerCase()))
      throw new TypeError('Use files for encoded formats');
    staged = [
      stageGeoJSON(structuredClone(input), {
        ...stage,
        crs: geoJSONStorageCRS(input, crs) ?? parseCRS(4326),
      }),
    ];
  }
  return buildVectorDataset({
    id,
    name,
    info: { crs, metadata: staged.length === 1 ? staged[0].metadata : undefined },
    adapters,
    staged,
    signal,
  });
}

/** Exports all layers. Multiple output files retain their companion names and bytes. */
export async function writeVector(
  dataset: VectorDataset,
  options: WriteVectorOptions,
): Promise<VectorFile[]> {
  options.signal?.throwIfAborted();
  const { exportVectorFiles } = await import('../../../engine/data/formats');
  return exportVectorFiles(dataset, { ...options, adapters: defaultDataAdapters });
}
