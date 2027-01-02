import { featureIdHighWater } from '../../domain/data/identity';
import { detached } from './capture';
import type { VectorDataset, DataLayer, DataLayerBase } from '../../domain/data/dataset';
import type { DatasetResolver } from '../../domain/data/replacements';
import { createDataTable, inferFields } from '../../domain/data/table';
import { validateVectorDataset } from '../../domain/data/validate';
import { equalsCRS, parseCRS } from '../../domain/geo/crs/crs';
import type { AssetRef } from '../../domain/snapshots/workspace';
import { EmapError } from '../../shared/emap-error';
import { awaitWithSignal } from '../../shared/await-with-signal';

function invalid(message: string): never {
  throw new EmapError('INVALID_INPUT', message);
}

function privateLayer(input: DataLayer): DataLayer {
  if (typeof input.name !== 'string' || !input.name.trim())
    invalid('Expected a replacement layer name');
  if (input.fields !== undefined && !Array.isArray(input.fields))
    invalid('Expected a field schema');
  if (
    !Array.isArray(input.featureIds) &&
    !(input.featureIds instanceof Uint32Array) &&
    !(input.featureIds instanceof Float64Array)
  )
    invalid('Expected native feature IDs');
  if (
    typeof input.id !== 'string' ||
    !input.id.trim() ||
    typeof input.sourceId !== 'string' ||
    !input.sourceId.trim()
  )
    invalid('Expected a layer identity and source owner');
  const base: DataLayerBase = {
    id: input.id,
    sourceId: input.sourceId,
    name: input.name,
    layout: input.layout,
    featureIds: Array.from(input.featureIds),
    metadata: {
      ...detached(input.metadata),
      featureIdHighWater: featureIdHighWater(input),
    },
  };
  if (input.fields) base.fields = detached(input.fields);
  if (input.data) {
    const rows = input.data.getRecords();
    if (
      !Array.isArray(rows) ||
      rows.length !== input.data.size() ||
      rows.length !== input.featureIds.length
    )
      invalid('Record alignment mismatch');
    for (const row of rows) {
      if (
        !row ||
        typeof row !== 'object' ||
        Array.isArray(row) ||
        (Object.getPrototypeOf(row) !== Object.prototype && Object.getPrototypeOf(row) !== null)
      )
        invalid('Expected one attribute record per feature');
    }
    const records = detached(rows);
    base.data = createDataTable(records);
    base.fields ??= inferFields(records);
  }
  switch (input.geometry_type) {
    case 'table':
      if (input.shapes !== null) invalid('Unexpected table geometry');
      return { ...base, geometry_type: 'table', shapes: null };
    case 'point': {
      const { xx, yy, featureOffsets } = input.shapes;
      return {
        ...base,
        geometry_type: 'point',
        shapes: {
          xx: new Float64Array(xx),
          yy: new Float64Array(yy),
          featureOffsets: new Uint32Array(featureOffsets),
        },
      };
    }
    case 'polygon':
    case 'polyline': {
      const { featureOffsets, partOffsets, arcIds } = input.shapes;
      return {
        ...base,
        geometry_type: input.geometry_type,
        shapes: {
          featureOffsets: new Uint32Array(featureOffsets),
          partOffsets: new Uint32Array(partOffsets),
          arcIds: new Int32Array(arcIds),
        },
      };
    }
    default:
      return invalid('Unknown replacement geometry');
  }
}

export async function resolveReplacement(
  previous: VectorDataset,
  asset: AssetRef,
  resolver?: DatasetResolver,
  signal?: AbortSignal,
): Promise<VectorDataset> {
  signal?.throwIfAborted();
  if (!resolver)
    throw new EmapError(
      'CAPABILITY_UNAVAILABLE',
      'The host must supply a private dataset resolver',
    );
  if (
    asset?.kind !== 'asset' ||
    asset.format !== 'vector' ||
    typeof asset.path !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(asset.path) ||
    asset.path.includes('..')
  )
    invalid('Expected an opaque private vector handle');
  const pending = resolver({ datasetId: previous.id, assetId: asset.path, signal });
  const input = signal ? await awaitWithSignal(Promise.resolve(pending), signal) : await pending;
  signal?.throwIfAborted();
  if (
    input?.kind !== 'vector' ||
    input.id !== previous.id ||
    !Array.isArray(input.layers) ||
    input.layers.length !== previous.layers.length
  )
    throw new EmapError(
      'TARGET_OUT_OF_SCOPE',
      'Replacement must retain the complete dataset identity',
    );
  const original = previous.info.crs;
  const current = input.info.crs ? parseCRS(input.info.crs) : undefined;
  if (original || current) {
    if (
      !original ||
      !current ||
      (!equalsCRS(original, current) &&
        !(original.type === 'unknown' && current.type === 'unknown'))
    )
      throw new EmapError('CRS_CONFLICT', 'Replacement cannot change the authoritative CRS');
  }
  const result = captureVector(input);
  const layersById = new Map(result.layers.map((layer) => [layer.id, layer]));
  result.name = previous.name;
  result.info = detached(previous.info);
  result.layers = previous.layers.map((original) => {
    signal?.throwIfAborted();
    const incoming = layersById.get(original.id);
    if (!incoming || incoming.sourceId !== original.sourceId)
      throw new EmapError('TARGET_OUT_OF_SCOPE', 'Missing authorized layer');
    incoming.metadata = {
      ...incoming.metadata,
      featureIdHighWater: Math.max(featureIdHighWater(original), featureIdHighWater(incoming)),
    };
    return incoming;
  });
  signal?.throwIfAborted();
  return result;
}

function nativeHeader(value: unknown): value is VectorDataset {
  return (
    typeof value === 'object' &&
    value !== null &&
    'kind' in value &&
    value.kind === 'vector' &&
    'layers' in value &&
    Array.isArray(value.layers) &&
    value.layers.length > 0 &&
    'id' in value &&
    typeof value.id === 'string' &&
    !!value.id.trim() &&
    'name' in value &&
    typeof value.name === 'string' &&
    !!value.name.trim() &&
    'info' in value &&
    typeof value.info === 'object' &&
    value.info !== null &&
    !Array.isArray(value.info)
  );
}

export function captureVector(input: unknown): VectorDataset {
  if (!nativeHeader(input)) invalid('Expected a native vector dataset');
  validateVectorDataset(input);
  const info = detached(input.info);
  if (info.crs) info.crs = parseCRS(info.crs);
  const result: VectorDataset = {
    kind: 'vector',
    id: input.id,
    name: input.name,
    layers: input.layers.map(privateLayer),
    info,
  };
  const arcs = input.arcs;
  if (arcs) {
    result.arcs = {
      nn: new Uint32Array(arcs.nn),
      ii: new Uint32Array(arcs.ii),
      xx: new Float64Array(arcs.xx),
      yy: new Float64Array(arcs.yy),
      bb: new Float64Array(arcs.bb),
    };
    if (arcs.zz) result.arcs.zz = new Float64Array(arcs.zz);
  }
  validateVectorDataset(result);
  return result;
}
