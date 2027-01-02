import type { Origin } from '../../../domain/connections/persistence';
import type { DataAdapters } from '../../../domain/data/adapters';
import type { GeometryType, VectorDataset } from '../../../domain/data/dataset';
import {
  type CRSService,
  CRSDefinitions,
  equalsCRS,
  parseCRS,
  preferDefinition,
} from '../../../domain/geo/crs/crs';
import type { RasterLeasePool } from '../../../domain/raster/dataset';
import type { JsonData, SerializableSourceConfig } from '../../../domain/snapshots/workspace';
import type {
  SourceAddOptions,
  SourceEntry,
  SourceLoadRequest,
} from '../../../domain/source/config';
import { EmapError } from '../../../shared/emap-error';
import type { ComputeMemory } from '../../compute/memory';
import type { ConnectionPool, ResourceLease } from '../../connections/pool';
import { detached } from '../../data/capture';
import { markParsedRows, storedBytes } from '../../data/size';
import { hasPaths, stageGeoJSON, type StagedVector, type StageOptions } from '../../data/vector';
import { captureVector } from '../../data/replacements';
import type { SourceRecord } from '../catalog';
import type { InputTarget } from './targets';

export interface SourceReaders {
  readonly crsService?: CRSService;
  readonly adapters?: DataAdapters;
  readonly connections?: ConnectionPool;
  readonly canSave?: () => boolean;
  readonly raster?: (data: unknown, signal?: AbortSignal) => Promise<RasterLeasePool>;
  readonly files?: (
    files: readonly File[],
    options: StageOptions & { format?: string; signal?: AbortSignal },
  ) => Promise<StagedVector[]>;
  readonly write?: (
    dataset: import('../../../domain/data/dataset').VectorDataset,
    options: { format: string; signal?: AbortSignal },
  ) => Promise<{ name: string; content: Uint8Array }[]>;
  readonly maxBytes?: number;
}
export interface Decoded extends InputTarget {
  readonly record: SourceRecord;
  readonly parts: readonly StagedVector[];
  readonly estimatedBytes: number;
}
function invalid(message: string): never {
  throw new EmapError('INVALID_INPUT', message);
}

function metadata(
  input: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, JsonData>> | undefined {
  if (!input) return;
  const serialized = JSON.stringify(input, (_name, value: unknown) => {
    if (
      !['boolean', 'string', 'number', 'object'].includes(typeof value) ||
      (typeof value === 'number' && !Number.isFinite(value))
    )
      invalid('Only finite JSON data can be persisted');
    return value;
  });
  return JSON.parse(serialized) as Record<string, JsonData>;
}

function isFile(value: unknown): value is File {
  return (
    !!value &&
    typeof value === 'object' &&
    'arrayBuffer' in value &&
    typeof value.arrayBuffer === 'function' &&
    'size' in value &&
    typeof value.size === 'number'
  );
}

function cloneData(input: unknown): unknown {
  if (isFile(input)) return input;
  if (ArrayBuffer.isView(input))
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength).slice();
  if (Array.isArray(input) && input.every(isFile)) return [...input];
  if (input instanceof ArrayBuffer) return input.slice(0);
  return detached(input);
}

function captureEntry(entry: SourceEntry): SourceEntry {
  if (!entry || typeof entry !== 'object') invalid('Invalid source configuration');
  if ('data' in entry) {
    const { data, ...options } = entry;
    if (options.resources !== undefined || data === undefined || data === null)
      invalid('Specify exactly one source input');
    const captured =
      entry.type === 'raster' || entry.type === 'image'
        ? data
        : entry.format?.toLowerCase() === 'native'
          ? captureVector(data)
          : cloneData(data);
    return { ...structuredClone(options), data: captured } as SourceEntry;
  }
  return structuredClone(entry);
}

export interface CapturedRequest {
  readonly entries: readonly SourceEntry[];
  readonly options: SourceAddOptions;
  readonly sizes: readonly number[];
  readonly release: () => void;
}

export function captureRequest(
  request: SourceLoadRequest,
  memory: ComputeMemory,
  maxBytes?: number,
): CapturedRequest {
  const entries = 'entry' in request ? [request.entry] : request.entries;
  let total = 0;
  let resident = 0;
  const sizes = entries.map((entry) => {
    const bytes = 'data' in entry ? inputBytes(entry.data, entry.type, entry.format) : 0;
    total += bytes;
    // A windowed file is retained by reference. The raster reader budgets decoded windows.
    if (!(entry.type === 'raster' && 'data' in entry && isFile(entry.data))) resident += bytes;
    if (maxBytes !== undefined && total > maxBytes)
      throw new EmapError('RESOURCE_LIMIT', 'The batch exceeds the import budget');
    return bytes;
  });
  const release = memory.claim('message', resident);
  try {
    return {
      entries: entries.map(captureEntry),
      options: 'entries' in request ? structuredClone(request.options ?? {}) : {},
      sizes,
      release,
    };
  } catch (error) {
    release();
    throw error;
  }
}

function inputBytes(value: unknown, type: SourceEntry['type'], format?: string): number {
  if (isFile(value)) {
    if (!Number.isSafeInteger(value.size) || value.size < 0)
      invalid('Expected a finite input size');
    return value.size;
  }
  if (typeof value === 'string') return value.length * 2;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value.byteLength;
  if (Array.isArray(value) && value.every(isFile))
    return value.reduce((sum, file) => sum + inputBytes(file, type), 0);
  if (type !== 'vector' && type !== 'table') return 0;
  let bytes = storedBytes(value);
  if (format?.toLowerCase() === 'native') {
    const dataset = value as VectorDataset;
    for (const layer of dataset.layers ?? [])
      if (layer.data) bytes += storedBytes(layer.data.getRecords());
  }
  return bytes;
}
function geometryType(input: unknown): GeometryType | undefined {
  if (
    input === undefined ||
    input === 'polygon' ||
    input === 'polyline' ||
    input === 'point' ||
    input === 'table'
  )
    return input;
  return invalid('Unsupported geometry type');
}
function stringOption(input: unknown) {
  if (input === undefined || typeof input === 'string') return input;
  return invalid('Expected a string option');
}
function inputFormat(data: unknown, format?: string) {
  if (format) return format.toLowerCase();
  if (Array.isArray(data) && isFile(data[0])) data = data[0];
  return (
    (isFile(data) && data.name ? data.name.split('.').pop()?.toLowerCase() : undefined) ?? 'geojson'
  );
}
async function decodePart(
  data: unknown,
  entry: SourceEntry,
  readers: SourceReaders,
  signal: AbortSignal,
): Promise<{ format: string; parts: StagedVector[] }> {
  const name =
    entry.name ?? (isFile(data) && data.name ? data.name.replace(/\.[^.]+$/, '') : entry.id);
  const options: StageOptions = {
    adapters: readers.adapters,
    sourceId: entry.id,
    layerId: crypto.randomUUID(),
    name,
    idField: stringOption(entry.options?.idField),
    geometryType: entry.type === 'table' ? 'table' : geometryType(entry.options?.geometryType),
  };
  const files = Array.isArray(data) && data.length && data.every(isFile) ? data : undefined;
  const format = inputFormat(data, entry.format);
  if (format === 'native') {
    const { layers, arcs, info } = entry.resources ? captureVector(data) : (data as VectorDataset);
    const part = {
      layers: layers.map((layer) => ({ ...layer, sourceId: entry.id, id: crypto.randomUUID() })),
      arcs,
      crs: info.crs,
    };
    return { format, parts: [part] };
  }
  if ((files && files.length > 1) || !['geojson', 'json'].includes(format)) {
    if (!readers.files)
      throw new EmapError('CAPABILITY_UNAVAILABLE', 'Install a decoder for this format');
    const buffer = data instanceof Uint8Array ? data.slice().buffer : data;
    const input =
      files ??
      (isFile(data)
        ? [data]
        : typeof buffer === 'string' || buffer instanceof ArrayBuffer
          ? [new File([buffer], name + '.' + format)]
          : undefined);
    if (!input) invalid('File data is required for this decoder');
    const parts = await readers.files(input, { ...options, format: entry.format, signal });
    return { format, parts };
  }
  if (files) data = files[0];
  if (isFile(data)) data = await data.arrayBuffer();
  signal.throwIfAborted();
  if (ArrayBuffer.isView(data) || data instanceof ArrayBuffer)
    data = new TextDecoder('utf-8', { fatal: true }).decode(data);
  const text = typeof data === 'string' ? data : undefined;
  if (typeof data === 'string') {
    if (
      entry.type === 'vector' &&
      /"type"\s*:\s*"(?:Multi)?(?:LineString|Polygon)"/u.test(data.slice(0, 2048))
    )
      readers.adapters?.topology.prefetch?.();
    data = JSON.parse(data);
  }
  if (data && typeof data === 'object' && 'type' in data && data.type === 'Topology') {
    if (!readers.files) throw new EmapError('CAPABILITY_UNAVAILABLE', 'Install a TopoJSON decoder');
    const file = new File([text ?? JSON.stringify(data)], name + '.topojson');
    const parts = await readers.files([file], { ...options, format: 'topojson', signal });
    return { format: 'topojson', parts };
  }
  if (Array.isArray(data) && entry.type === 'table')
    data = {
      type: 'FeatureCollection',
      features: data.map((properties: unknown) => ({
        type: 'Feature',
        properties,
        geometry: null,
      })),
    };
  const part = stageGeoJSON(data, options);
  if (text !== undefined) {
    for (const layer of part.layers) if (layer.data) markParsedRows(layer.data.getRecords());
  }
  return { format, parts: [part] };
}

export function sourceParser(readers: SourceReaders): CRSService['parse'] {
  const service = readers.crsService;
  return service ? service.parse.bind(service) : parseCRS;
}

function chooseCrs(
  entry: SourceEntry,
  parts: readonly StagedVector[],
  defaults: SourceAddOptions,
  inputs: readonly unknown[],
  parse: CRSService['parse'],
) {
  let declared = 'crs' in entry && entry.crs ? parse(entry.crs) : undefined;
  for (const part of parts) {
    if (!part.crs) continue;
    if (declared && declared.type !== 'unknown' && !equalsCRS(declared, part.crs))
      throw new EmapError(
        'CRS_CONFLICT',
        'Conflicting source definitions. Split files into distinct sources',
      );
    declared =
      declared && declared.type !== 'unknown' ? preferDefinition(declared, part.crs) : part.crs;
  }
  if (
    entry.type === 'vector' &&
    !declared &&
    !entry.sourceCrs &&
    !defaults.sourceCrs &&
    inputs.every((input) => ['geojson', 'json'].includes(inputFormat(input, entry.format)))
  ) {
    declared = parseCRS(CRSDefinitions.WGS84);
  }
  return declared;
}

function fileNames(inputs: readonly unknown[]): string[] {
  const names: string[] = [];
  for (const value of inputs) {
    const files = Array.isArray(value) && isFile(value[0]) ? value : [value];
    for (const file of files) {
      if (!isFile(file) || !file.name) continue;
      const name = file.name.split(/[\\/]/).pop();
      if (name) names.push(name);
    }
  }
  return names;
}

export async function decodeEntry(
  entry: SourceEntry,
  defaults: SourceAddOptions,
  readers: SourceReaders,
  signal: AbortSignal,
  capturedBytes?: number,
): Promise<Decoded> {
  const { id, type, target, preserveCrs } = entry;
  const parse = sourceParser(readers);
  if (!['vector', 'table', 'raster', 'image', 'raster-tile', 'vector-tile'].includes(type))
    invalid('Unknown source type');
  if (entry.readOnly !== undefined && typeof entry.readOnly !== 'boolean')
    invalid('Invalid readOnly flag');
  const common = {
    id,
    type,
    target,
    preserveCrs,
    sourceCrs: entry.sourceCrs ? parse(entry.sourceCrs) : undefined,
  };
  let resources: ResourceLease | undefined;
  let raster: RasterLeasePool | undefined;
  try {
    let inputs: readonly unknown[] = [];
    if (entry.resources) {
      if (!entry.resources.length) invalid('At least one resource is required');
      if (!readers.connections)
        throw new EmapError('SERVICE_UNAVAILABLE', 'No connection provider installed');
      resources = await readers.connections.acquire(entry.resources, signal);
      if (!resources.complete || !resources.available)
        throw new EmapError('RESOURCE_UNAVAILABLE', 'A complete dataset is required');
      inputs = resources.values;
    } else if ('data' in entry) inputs = [entry.data];
    else if (
      !('tiles' in entry) ||
      !entry.tiles?.length ||
      entry.tiles.some((url) => typeof url !== 'string' || !url.trim())
    )
      invalid('A tile URL template is required');
    signal.throwIfAborted();
    let estimatedBytes = capturedBytes ?? 0;
    if (capturedBytes === undefined || resources)
      for (const value of inputs) estimatedBytes += inputBytes(value, type, entry.format);
    if (readers.maxBytes !== undefined && estimatedBytes > readers.maxBytes)
      throw new EmapError('RESOURCE_LIMIT', 'Source exceeds import budget');
    const parts: StagedVector[] = [];
    let resourceByLayer: Record<string, number> | undefined;
    let format = entry.format;
    let origin: Origin | undefined;
    if (type === 'vector' || type === 'table') {
      const bundle =
        inputs.length > 1 &&
        inputs.every(isFile) &&
        inputs.some((data) => !['json', 'geojson'].includes(inputFormat(data, entry.format)));
      const groups = bundle ? [inputs] : inputs;
      let detectedFormat: string | undefined;
      if (resources && groups.length > 1) resourceByLayer = {};
      for (const [index, data] of groups.entries()) {
        const decoded = await decodePart(data, entry, readers, signal);
        if (resourceByLayer)
          for (const part of decoded.parts)
            for (const layer of part.layers) resourceByLayer[layer.id] = index;
        detectedFormat =
          detectedFormat && detectedFormat !== decoded.format ? 'mixed' : decoded.format;
        parts.push(...decoded.parts);
        if (entry.resources?.length === 1) format = decoded.format;
      }
      if (
        !detectedFormat ||
        !parts.length ||
        parts.some(
          (part) => !part.layers.length || part.layers.some((layer) => layer.sourceId !== id),
        )
      )
        invalid('A decoder returned invalid layer ownership');
      const files = fileNames(inputs);
      if (resources || files.length) {
        origin = {
          format: detectedFormat,
          resources: resources?.locators ?? [],
          files,
          time: new Date().toISOString(),
        };
      }
      if (
        type === 'table' &&
        parts.some((part) => part.layers.some((layer) => layer.geometry_type !== 'table'))
      )
        invalid('A table input cannot contain geometry');
    }
    if (type === 'raster' || type === 'image') {
      if (!readers.raster)
        throw new EmapError('SERVICE_UNAVAILABLE', 'No raster provider installed');
      if (inputs.length !== 1) invalid('Expected a single raster resource');
      raster = await readers.raster(inputs[0], signal);
    }
    const crs = chooseCrs(entry, parts, defaults, inputs, parse);
    const supplied = common.sourceCrs ?? defaults.sourceCrs;
    const config: SerializableSourceConfig = {
      readOnly: entry.readOnly,
      access: entry.access ?? (isFile(inputs[0]) ? 'file' : 'memory'),
      resources: resources?.locators,
      format,
      tiles: 'tiles' in entry ? entry.tiles : undefined,
      crs:
        supplied && crs && equalsCRS(supplied, crs)
          ? preferDefinition(crs, supplied)
          : (supplied ?? crs),
      metadata: metadata(entry.metadata),
      options: metadata(entry.options),
    };
    const record: SourceRecord = {
      snapshot: {
        id,
        type,
        name: entry.name ?? id,
        config,
        origin,
        ...(resourceByLayer && { resourceByLayer }),
      },
      generation: crypto.randomUUID(),
      resources,
      raster,
      rasterDatasetId: raster ? crypto.randomUUID() : undefined,
      rasterInput: raster ? inputs[0] : undefined,
    };
    const layers = parts.flatMap((part) => part.layers);
    return {
      ...common,
      record,
      parts,
      crs,
      estimatedBytes,
      paths: hasPaths(layers),
      empty: layers.every((layer) => !layer.featureIds.length),
    };
  } catch (error) {
    await Promise.all([resources?.release(), raster?.close()]);
    throw error;
  }
}

export async function closeRecords(records: Iterable<SourceRecord>) {
  const cleanup: Promise<void>[] = [];
  for (const record of records) {
    if (record.raster) cleanup.push(record.raster.close());
    if (record.resources) cleanup.push(record.resources.release());
  }
  const results = await Promise.allSettled(cleanup);
  const errors = results
    .filter((result) => result.status === 'rejected')
    .map((result): unknown => result.reason);
  if (errors.length) throw new AggregateError(errors, 'Failed to close source readers');
}
