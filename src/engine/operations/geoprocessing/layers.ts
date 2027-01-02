import type {
  VectorDataset,
  DataLayer,
  FeatureId,
  PathShapes,
  PointShapes,
  ArcCollection,
} from '../../../domain/data/dataset';
import type { DataAdapters } from '../../../domain/data/adapters';
import { createArcCollection, arcIndex } from '../../../domain/data/arcs';
import { validateVectorDataset } from '../../../domain/data/validate';
import { createDataTable, bindTables } from '../../../domain/data/table';
import { indexFeatureIds } from '../../../domain/data/identity';
import { equalsCRS } from '../../../domain/geo/crs/crs';
import { EmapError } from '../../../shared/emap-error';
import { buildVectorDataset } from '../../data/vector';

type SpatialPart = { layer: DataLayer; arcs?: ArcCollection; indices: readonly number[] };

function resolve(dataset: VectorDataset, id: string) {
  const layer = new Map(dataset.layers.map((layer) => [layer.id, layer])).get(id);
  if (!layer) throw new EmapError('TARGET_OUT_OF_SCOPE', 'Unknown native layer ' + id);
  return layer;
}

function select(
  layer: DataLayer,
  arcs?: ArcCollection,
  selection?: readonly FeatureId[],
): SpatialPart {
  const indices: number[] = [];
  const chosen = selection ? indexFeatureIds(selection) : undefined;
  for (let i = 0; i < layer.featureIds.length; i++) {
    if (!chosen || chosen.has(layer.featureIds[i]!)) indices.push(i);
  }
  if (chosen && chosen.size !== indices.length)
    throw new EmapError('STALE_REFERENCE', 'A frozen feature ID no longer exists');
  return { layer, arcs, indices };
}

function materialize(
  template: DataLayer,
  parts: SpatialPart[],
  signal: AbortSignal,
  update?: { layer: DataLayer; arcs?: ArcCollection; rows: Map<FeatureId, number> },
) {
  const ids: FeatureId[] = [];
  const records: Record<string, unknown>[] = [];
  const attributes = parts.some((p) => !!p.layer.data);
  const offsets = [0],
    starts = [0],
    references: number[] = [];
  const xx: number[] = [],
    yy: number[] = [],
    nn: number[] = [],
    zz: number[] = [];
  let thresholds: boolean | undefined;
  const updates = new Map<number, number>();
  for (const part of parts) {
    const original = new Map<number, number>();
    for (const index of part.indices) {
      signal.throwIfAborted();
      const id = part.layer.featureIds[index]!;
      ids.push(id);
      if (attributes) records.push(part.layer.data?.getRecordAt(index) ?? {});
      const replacement = update?.rows.get(id);
      const { layer, arcs } = replacement === undefined ? part : update!;
      const mapping = replacement === undefined ? original : updates;
      const row = replacement ?? index;
      if (!layer.shapes) continue;
      const first = layer.shapes.featureOffsets[row],
        end = layer.shapes.featureOffsets[row + 1];
      if (layer.geometry_type === 'point') {
        for (let pos = first; pos < end; pos++) {
          xx.push(layer.shapes.xx[pos]);
          yy.push(layer.shapes.yy[pos]);
        }
        offsets.push(xx.length);
        continue;
      }
      const { partOffsets, arcIds } = layer.shapes;
      for (let i = first; i < end; i++) {
        if (!arcs) throw new EmapError('INVALID_INPUT', 'Missing path topology');
        for (let j = partOffsets[i]; j < partOffsets[i + 1]; j++) {
          const signed = arcIds[j];
          const old = arcIndex(signed);
          let mapped = mapping.get(old);
          if (mapped === undefined) {
            mapped = nn.length;
            mapping.set(old, mapped);
            if (thresholds !== undefined && thresholds !== !!arcs.zz)
              throw new EmapError('LOSSY_CONVERSION', 'Cannot combine different threshold layouts');
            thresholds = !!arcs.zz;
            const start = arcs.ii[old];
            const count = arcs.nn[old];
            nn.push(count);
            for (let k = start; k < start + count; k++) {
              xx.push(arcs.xx[k]);
              yy.push(arcs.yy[k]);
              if (arcs.zz) zz.push(arcs.zz[k]);
            }
          }
          references.push(signed < 0 ? ~mapped : mapped);
        }
        starts.push(references.length);
      }
      offsets.push(starts.length - 1);
    }
  }
  const base = {
    id: template.id,
    sourceId: template.sourceId,
    name: template.name,
    layout: template.layout,
    featureIds: ids,
    data: attributes ? createDataTable(structuredClone(records)) : undefined,
    fields: structuredClone(template.fields),
    metadata: structuredClone(template.metadata),
  };
  const featureOffsets = Uint32Array.from(offsets);
  let layer: DataLayer;
  switch (template.geometry_type) {
    case 'table':
      layer = { ...base, geometry_type: 'table', shapes: null };
      break;
    case 'point': {
      const shapes: PointShapes = {
        featureOffsets,
        xx: Float64Array.from(xx),
        yy: Float64Array.from(yy),
      };
      layer = { ...base, geometry_type: 'point', shapes };
      break;
    }
    case 'polygon':
    case 'polyline': {
      const shapes: PathShapes = {
        featureOffsets,
        partOffsets: Uint32Array.from(starts),
        arcIds: Int32Array.from(references),
      };
      layer = { ...base, geometry_type: template.geometry_type, shapes };
    }
  }
  const arcs = nn.length
    ? createArcCollection(
        Uint32Array.from(nn),
        Float64Array.from(xx),
        Float64Array.from(yy),
        thresholds ? Float64Array.from(zz) : undefined,
      )
    : undefined;
  return { layer, arcs };
}

export async function isolateLayer(
  dataset: VectorDataset,
  layerId: string,
  featureIds: readonly FeatureId[] | undefined,
  signal: AbortSignal,
  _adapters: DataAdapters,
): Promise<VectorDataset> {
  signal.throwIfAborted();
  const layer = resolve(dataset, layerId);
  const detached = materialize(layer, [select(layer, dataset.arcs, featureIds)], signal);
  const view: VectorDataset = {
    kind: 'vector',
    id: dataset.id,
    name: layer.name,
    info: {
      crs: structuredClone(dataset.info.crs),
      format: dataset.info.format,
      encoding: dataset.info.encoding,
    },
    layers: [detached.layer],
    arcs: detached.arcs,
  };
  validateVectorDataset(view);
  return view;
}

function matchingColumns(target: DataLayer, incoming: DataLayer) {
  const fields = target.fields ?? [];
  const other = incoming.fields ?? [];
  if (fields.length !== other.length) return false;
  if (!fields.length) {
    const names = target.data?.getFields() ?? [];
    const namesIn = incoming.data?.getFields() ?? [];
    return names.length === namesIn.length && names.every((name, i) => name === namesIn[i]);
  }
  return fields.every((field, index) => {
    const next = other[index]!;
    return (
      field.name === next.name &&
      field.type === next.type &&
      field.nullable === next.nullable &&
      field.length === next.length &&
      field.scale === next.scale &&
      field.precision === next.precision &&
      field.nativeType === next.nativeType
    );
  });
}

export async function writeLayerResult(
  dataset: VectorDataset,
  layerId: string,
  result: VectorDataset,
  mode: 'append' | 'replace' | 'update',
  signal: AbortSignal,
  adapters: DataAdapters,
  selection?: readonly FeatureId[],
): Promise<VectorDataset> {
  signal.throwIfAborted();
  if (mode !== 'append' && mode !== 'replace' && mode !== 'update')
    throw new EmapError('INVALID_INPUT', 'Unsupported layer publication policy');
  const target = resolve(dataset, layerId);
  const incoming = result.layers[0];
  if (!incoming || result.layers.length !== 1)
    throw new EmapError('INVALID_INPUT', 'Expected one native result layer');
  const source = dataset.info.crs,
    computed = result.info.crs;
  if ((source || computed) && (!source || !computed || !equalsCRS(source, computed)))
    throw new EmapError('CRS_CONFLICT', 'Output storage coordinates differ from the target');
  validateVectorDataset(result);
  if (
    mode === 'append' &&
    (target.geometry_type !== incoming.geometry_type ||
      target.layout !== incoming.layout ||
      !matchingColumns(target, incoming))
  )
    throw new EmapError('LOSSY_CONVERSION', 'Append requires matching geometry and fields');
  const parts = [mode === 'update' ? select(target, dataset.arcs) : select(incoming, result.arcs)];
  if (mode === 'append') {
    parts.unshift(select(target, dataset.arcs));
    const ids = indexFeatureIds(target.featureIds);
    for (const id of incoming.featureIds)
      if (ids.has(id)) throw new EmapError('WRITE_CONFLICT', 'Append would duplicate a feature ID');
  }
  let update;
  if (mode === 'update') {
    if (!selection?.length)
      throw new EmapError('CAPABILITY_UNAVAILABLE', 'Update requires an explicit feature mapping');
    const expected = indexFeatureIds(selection);
    const rows = indexFeatureIds(incoming.featureIds);
    let matched = 0;
    for (const id of target.featureIds) if (expected.has(id)) matched++;
    if (
      target.geometry_type !== incoming.geometry_type ||
      target.layout !== incoming.layout ||
      matched !== expected.size ||
      rows.size !== expected.size ||
      selection.some((id) => !rows.has(id))
    )
      throw new EmapError(
        'WRITE_CONFLICT',
        'The transform changed the selected feature identities or geometry type',
      );
    update = { layer: incoming, arcs: result.arcs, rows };
  }
  const projected = materialize(mode === 'replace' ? incoming : target, parts, signal, update);
  const replacement = {
    ...projected.layer,
    id: target.id,
    sourceId: target.sourceId,
    name: target.name,
    metadata: { ...structuredClone(target.metadata), ...projected.layer.metadata },
  };
  const previousHighWater = target.metadata?.featureIdHighWater;
  const currentHighWater = projected.layer.metadata?.featureIdHighWater;
  if (typeof previousHighWater === 'number' || typeof currentHighWater === 'number') {
    replacement.metadata.featureIdHighWater = Math.max(
      typeof previousHighWater === 'number' ? previousHighWater : 0,
      typeof currentHighWater === 'number' ? currentHighWater : 0,
    );
  }
  const changed: DataLayer[] = [replacement];
  await bindTables(changed, adapters.tables, signal);
  const staged = dataset.layers.map((layer) =>
    layer === target
      ? { layers: changed, arcs: projected.arcs }
      : { layers: [layer], arcs: dataset.arcs },
  );
  return buildVectorDataset({
    id: dataset.id,
    name: dataset.name,
    info: structuredClone(dataset.info),
    staged,
    builder: adapters.topology,
    signal,
  });
}
