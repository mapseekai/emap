import type { VectorDataset } from '../../domain/data/dataset';
import type {
  GeoPackageDataset as Decoded,
  GeoPackageMetadata,
  GeoPackageWorkerOptions as WorkerOptions,
  ImportGeoPackageOptions as CodecOptions,
} from './types';

export interface ImportGeoPackageOptions extends Omit<CodecOptions, 'noTopology'> {
  /** Defaults to a new ID for this import. */
  sourceId?: string;
  /** Subsequent output layers receive a stable ordinal suffix. */
  layerId?: string;
  /** Require a unique feature identifier within every selected layer. */
  idField?: string;
}

export interface GeoPackageWorkerOptions
  extends ImportGeoPackageOptions,
    Pick<WorkerOptions, 'workerUrl' | 'workerRuntime' | 'transferInput'> {}

export type GeoPackageDataset = VectorDataset & {
  info: VectorDataset['info'] & { metadata: { geopackage: GeoPackageMetadata } };
};

async function materialize(
  decoded: Decoded,
  options: ImportGeoPackageOptions,
): Promise<GeoPackageDataset> {
  const { finishCodecImport } = await import('../mapshaper/formats/decode');
  options.signal?.throwIfAborted();
  const vector = finishCodecImport(decoded, 'gpkg', options);
  return {
    ...vector,
    info: { ...vector.info, metadata: { geopackage: structuredClone(decoded.info.geopackage) } },
  };
}

/** Import selected vector tables into one validated topology with table and CRS metadata. */
export async function importGeoPackage(
  input: ArrayBuffer | Uint8Array,
  options: ImportGeoPackageOptions = {},
): Promise<GeoPackageDataset> {
  options.signal?.throwIfAborted();
  const { importGeoPackage: decode } = await import('./import');
  const { sourceId, layerId, idField, ...settings } = options;
  const decoded = await decode(input, { ...settings, noTopology: false });
  return materialize(decoded, { sourceId, layerId, idField, signal: settings.signal });
}

/** Decode and jointly topologize in the worker, then publish an independent native result. */
export async function importGeoPackageInWorker(
  input: ArrayBuffer | Uint8Array,
  options: GeoPackageWorkerOptions,
): Promise<GeoPackageDataset> {
  options.signal?.throwIfAborted();
  const { importGeoPackageInWorker: decode } = await import('./worker');
  const { sourceId, layerId, idField, ...settings } = options;
  const decoded = await decode(input, { ...settings, noTopology: false });
  return materialize(decoded, { sourceId, layerId, idField, signal: settings.signal });
}
