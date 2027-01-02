import type { DataLayer, FeatureId, VectorDataset } from '../../domain/data/dataset';
import type { Lease, ReadOptions } from '../../domain/data/references';
import { createDataTable } from '../../domain/data/table';
import { validateVectorDataset } from '../../domain/data/validate';
import type {
  AssetRef,
  DataLayerSnapshot,
  DatasetSnapshot,
  SourceSnapshot,
  WorkspaceSnapshot,
  WorkspaceSnapshotService,
  RasterDatasetSnapshot,
} from '../../domain/snapshots/workspace';
import { EmapError } from '../../shared/emap-error';
import { type AssetStore, localAsset } from './assets';
import {
  decodeArcs,
  decodePaths,
  decodePoints,
  decodeRows,
  decodeValue,
  encodeArcs,
  encodeRows,
  encodeValue,
  encodeShapes,
} from './codec';
import { invalid, portable, validateWorkspaceSnapshot } from './validation';

export interface WorkspaceArchive
  extends Pick<
    WorkspaceSnapshot,
    'crs' | 'defaultDatasets' | 'sources' | 'connections' | 'extensions'
  > {
  readonly datasets: readonly VectorDataset[];
  readonly rasters?: readonly RasterDatasetSnapshot[];
  readonly rasterInputs?: ReadonlyMap<string, Uint8Array>;
  readonly highWaterMarks?: Readonly<Record<string, number>>;
}

export interface WorkspacePersistence {
  readonly assets: AssetStore;
  read(): Lease<WorkspaceArchive>;
  restore(archive: WorkspaceArchive, check: () => void): Promise<void>;
  authorize?(action: 'export' | 'manage', ids: readonly string[]): Promise<() => void>;
  collectRasters?(
    archive: WorkspaceArchive,
    write: Writer,
  ): Promise<readonly RasterDatasetSnapshot[]>;
  readonly report?: (message: string) => void;
  readonly resolveReadOnly?: (source: SourceSnapshot) => boolean;
}

export function ensureActive(options?: ReadOptions) {
  if (options?.signal?.aborted) throw new EmapError('CANCELLED', 'Snapshot operation cancelled');
}

function omitAbsent(value: unknown, ancestors = new Set<object>()) {
  if (!value || typeof value !== 'object') return;
  if (ancestors.has(value)) invalid('Circular metadata');
  ancestors.add(value);
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined && !Array.isArray(value)) Reflect.deleteProperty(value, key);
    else omitAbsent(item, ancestors);
  }
  ancestors.delete(value);
}

type Writer = (format: string, bytes: Uint8Array) => Promise<AssetRef>;
type Reader = (ref: AssetRef, format: string) => Promise<Uint8Array>;

async function captureLayer(
  layer: DataLayer,
  write: Writer,
  watermark?: number,
): Promise<DataLayerSnapshot> {
  const { id, sourceId, name, geometry_type, layout, fields, shapes, data, featureIds, metadata } =
    layer;
  if (metadata) portable(metadata);
  const high = watermark ?? metadata?.featureIdHighWater;
  if (high !== undefined && typeof high !== 'number') invalid('Invalid feature ID high water mark');
  return {
    id,
    sourceId,
    name,
    geometry_type,
    layout,
    ...(fields && {
      fields: fields.map(({ defaultValue, ...field }) =>
        defaultValue === undefined ? field : { ...field, defaultValue: encodeValue(defaultValue) },
      ),
    }),
    ...(metadata && { metadata }),
    ...(high !== undefined && { idHighWaterMark: high }),
    ...(shapes && { shapes: await write(`${geometry_type}.v1`, encodeShapes(shapes)) }),
    ...(data && { data: await write('records.v1', encodeRows(data.getRecords())) }),
    featureIds: await write('ids.v1', encodeRows(Array.from(featureIds))),
  };
}

function isFeatureId(value: unknown): value is FeatureId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

async function restoreLayer(layer: DataLayerSnapshot, read: Reader): Promise<DataLayer> {
  const {
    id,
    sourceId,
    name,
    layout,
    geometry_type,
    fields,
    data,
    shapes,
    metadata,
    idHighWaterMark,
  } = layer;
  const featureIds = decodeRows(await read(layer.featureIds, 'ids.v1'));
  if (!featureIds.every(isFeatureId)) invalid('Expected a vector of feature IDs');
  if (
    idHighWaterMark !== undefined &&
    featureIds.some((id) => typeof id === 'number' && id > idHighWaterMark)
  ) {
    invalid('Feature ID exceeds saved high water mark');
  }
  const records = data && decodeRows(await read(data, 'records.v1'));
  if (records && !records.every(isRecord)) invalid('Expected attribute rows');
  const base = {
    id,
    sourceId,
    name,
    layout,
    featureIds,
    ...(fields && {
      fields: fields.map(({ defaultValue, ...field }) =>
        defaultValue === undefined ? field : { ...field, defaultValue: decodeValue(defaultValue) },
      ),
    }),
    ...(records && { data: createDataTable(records) }),
    ...(metadata && { metadata }),
    ...(idHighWaterMark !== undefined && {
      metadata: { ...metadata, featureIdHighWater: idHighWaterMark },
    }),
  };
  if (geometry_type === 'table') {
    if (shapes) invalid('A table has no shape column');
    return { ...base, geometry_type, shapes: null };
  }
  if (!shapes) invalid(`Missing geometry in ${id}`);
  const bytes = await read(shapes, `${geometry_type}.v1`);
  if (geometry_type === 'point') return { ...base, geometry_type, shapes: decodePoints(bytes) };
  return { ...base, geometry_type, shapes: decodePaths(bytes) };
}

function migrate(input: WorkspaceSnapshot, host: WorkspacePersistence): WorkspaceSnapshot {
  if (input.version !== 1 && input.version !== 2)
    throw new EmapError('UNSUPPORTED_VERSION', 'Unknown workspace version');
  const snapshot = structuredClone(input);
  if (snapshot.version === 2) return snapshot;
  return {
    ...snapshot,
    version: 2,
    sources: snapshot.sources.map((source) => ({
      ...source,
      config: {
        ...source.config,
        readOnly: source.config.readOnly || (host.resolveReadOnly?.(source) ?? true),
      },
    })),
    datasets: snapshot.datasets.map((dataset) => {
      if (dataset.kind === 'raster' || dataset.name) return dataset;
      host.report?.(`Dataset ${dataset.id} had no name; using stable ID`);
      return { ...dataset, name: dataset.id };
    }),
  };
}

export function createWorkspaceSnapshotService(
  host: WorkspacePersistence,
  active: () => boolean = () => true,
): WorkspaceSnapshotService {
  function checkpoint(options?: ReadOptions) {
    if (!active()) throw new EmapError('SERVICE_DISPOSED', 'Snapshot plugin disposed');
    ensureActive(options);
  }
  async function capture(options?: ReadOptions) {
    checkpoint(options);
    const lease = host.read();
    try {
      const archive = lease.value;
      const verify = await host.authorize?.(
        'export',
        archive.sources.map((source) => source.id),
      );
      const check = () => {
        checkpoint(options);
        verify?.();
      };
      check();
      const directory = crypto.randomUUID();
      const transaction = await host.assets.begin();
      let ordinal = 0;
      const write: Writer = async (format, bytes) => {
        check();
        const path = `${directory}/${++ordinal}.bin`;
        await transaction.write(path, bytes);
        check();
        return { kind: 'asset', path, format, byteLength: bytes.byteLength };
      };
      try {
        const datasets: DatasetSnapshot[] = [];
        for (const dataset of archive.datasets) {
          validateVectorDataset(dataset);
          const { id, name, kind, info, arcs } = dataset;
          const layers: DataLayerSnapshot[] = [];
          for (const layer of dataset.layers) {
            layers.push(await captureLayer(layer, write, archive.highWaterMarks?.[layer.id]));
          }
          datasets.push({
            id,
            name,
            kind,
            info,
            layers,
            ...(arcs && { arcs: await write('arcs.v1', encodeArcs(arcs)) }),
          });
        }
        datasets.push(...(archive.rasters ?? []));
        if (host.collectRasters) datasets.push(...(await host.collectRasters(archive, write)));
        const snapshot: WorkspaceSnapshot = {
          version: 2,
          ...(archive.crs && { crs: archive.crs }),
          defaultDatasets: archive.defaultDatasets,
          sources: archive.sources,
          datasets,
          ...(archive.connections && { connections: archive.connections }),
          ...(archive.extensions && { extensions: archive.extensions }),
        };
        const committed = structuredClone(snapshot);
        omitAbsent(committed);
        validateWorkspaceSnapshot(committed);
        check();
        await transaction.commit();
        check();
        return committed;
      } catch (error) {
        await transaction.rollback();
        throw error;
      }
    } finally {
      lease.release();
    }
  }

  async function restore(input: WorkspaceSnapshot, options?: ReadOptions) {
    checkpoint(options);
    const snapshot = migrate(input, host);
    validateWorkspaceSnapshot(snapshot);
    const verify = await host.authorize?.(
      'manage',
      snapshot.sources.map((source) => source.id),
    );
    const check = () => {
      checkpoint(options);
      verify?.();
    };
    check();
    const read: Reader = async (ref, format) => {
      check();
      const file = localAsset(ref, format);
      const bytes = await host.assets.read(file.path);
      check();
      if (file.byteLength !== undefined && bytes.length !== file.byteLength)
        invalid(`Incorrect asset size: ${file.path}`);
      return bytes;
    };
    const datasets: VectorDataset[] = [];
    const rasters: RasterDatasetSnapshot[] = [];
    const rasterInputs = new Map<string, Uint8Array>();
    const highWaterMarks: Record<string, number> = {};
    for (const item of snapshot.datasets) {
      if (item.kind === 'raster') {
        if (item.asset.kind === 'asset')
          rasterInputs.set(item.sourceId, await read(item.asset, 'raster.v1'));
        rasters.push(item);
        continue;
      }
      const layers: DataLayer[] = [];
      const arcs = item.arcs && decodeArcs(await read(item.arcs, 'arcs.v1'));
      for (const layer of item.layers) {
        layers.push(await restoreLayer(layer, read));
        if (layer.idHighWaterMark !== undefined)
          Object.defineProperty(highWaterMarks, layer.id, {
            value: layer.idHighWaterMark,
            enumerable: true,
          });
      }
      const { kind, id, name, info } = item;
      const dataset = { kind, id, name, info, layers, ...(arcs && { arcs }) };
      validateVectorDataset(dataset);
      datasets.push(dataset);
    }
    checkpoint(options);
    const { sources, crs, defaultDatasets, connections } = snapshot;
    check();
    await host.restore(
      {
        crs,
        defaultDatasets,
        sources,
        datasets,
        rasters,
        connections,
        extensions: snapshot.extensions,
        highWaterMarks,
        rasterInputs,
      },
      check,
    );
  }
  return { capture, restore };
}
