import { arcIndex, createArcCollection } from './arcs';
import type {
  DataLayer,
  DataLayerBase,
  FeatureId,
  FieldSchema,
  PathShapes,
  PointShapes,
  VectorDataset,
} from './dataset';
import { createDataTable, inferFields } from './table';
import { checkedOffset } from './validate';

type PathLayer = Extract<DataLayer, { geometry_type: 'polygon' | 'polyline' }>;

function remapShapes(shapes: PathShapes, mapping: Int32Array): PathShapes {
  const signed = new Int32Array(shapes.arcIds.length);
  for (let i = 0; i < signed.length; i++) {
    const id = shapes.arcIds[i];
    const next = mapping[arcIndex(id)];
    if (next === undefined || next < 0) throw new RangeError('Invalid retained arc');
    signed[i] = id < 0 ? ~next : next;
  }
  return { ...shapes, arcIds: signed };
}

export function extractVectorLayers(
  dataset: VectorDataset,
  layers: readonly DataLayer[],
): VectorDataset {
  const result: VectorDataset = { ...dataset, layers: [...layers] };
  const arcs = dataset.arcs;
  if (!arcs) return result;
  const remap = new Int32Array(arcs.nn.length).fill(-1);
  let count = 0;
  let vertices = 0;
  for (const layer of layers) {
    if (layer.geometry_type !== 'polygon' && layer.geometry_type !== 'polyline') continue;
    for (const id of layer.shapes.arcIds) {
      const index = arcIndex(id);
      if (index >= remap.length) throw new RangeError('Missing referenced arc');
      if (remap[index] !== -1) continue;
      remap[index] = -2;
      vertices = checkedOffset(vertices + arcs.nn[index]);
      count++;
    }
  }
  if (!count) {
    delete result.arcs;
    return result;
  }
  const nn = new Uint32Array(count);
  const xx = new Float64Array(vertices);
  const yy = new Float64Array(vertices);
  const zz = arcs.zz ? new Float64Array(vertices) : undefined;
  let cursor = 0;
  let next = 0;
  for (let id = 0; id < remap.length; id++) {
    if (remap[id] === -1) continue;
    remap[id] = next;
    const start = arcs.ii[id];
    const end = start + arcs.nn[id];
    nn[next++] = arcs.nn[id];
    xx.set(arcs.xx.subarray(start, end), cursor);
    yy.set(arcs.yy.subarray(start, end), cursor);
    if (zz && arcs.zz) zz.set(arcs.zz.subarray(start, end), cursor);
    cursor += arcs.nn[id];
  }
  result.arcs = createArcCollection(nn, xx, yy, zz);
  result.layers = layers.map((layer) =>
    layer.geometry_type === 'polygon' || layer.geometry_type === 'polyline'
      ? { ...layer, shapes: remapShapes(layer.shapes, remap) }
      : layer,
  );
  return result;
}

function sameField(a: FieldSchema, b: FieldSchema): boolean {
  return (
    a.type === b.type &&
    a.precision === b.precision &&
    a.scale === b.scale &&
    a.length === b.length &&
    a.nativeType === b.nativeType
  );
}

function collectFields(layers: readonly DataLayer[]) {
  const fields = new Map<string, FieldSchema>();
  const maps: Array<Map<string, string>> = [];
  const reserved = new Set<string>();
  const all = layers.map((layer) => layer.fields ?? inferFields(layer.data?.getRecords() ?? []));
  for (const schema of all) for (const field of schema) reserved.add(field.name);
  for (const schema of all) {
    const mapping = new Map<string, string>();
    for (const field of schema) {
      let name = field.name;
      const old = fields.get(name);
      if (old && !sameField(old, field)) {
        let suffix = 2;
        while (reserved.has(`${name}_${suffix}`)) suffix++;
        name = `${name}_${suffix}`;
        reserved.add(name);
      }
      if (!fields.has(name)) fields.set(name, { ...field, name, nullable: true });
      mapping.set(field.name, name);
    }
    maps.push(mapping);
  }
  return { fields: [...fields.values()], maps };
}

function concatenatePoints(base: DataLayerBase, layers: DataLayer[]): DataLayer {
  let total = 0;
  for (const layer of layers) {
    if (layer.geometry_type !== 'point') throw new TypeError('Expected only point layers');
    total = checkedOffset(total + layer.shapes.xx.length);
  }
  const shapes: PointShapes = {
    featureOffsets: new Uint32Array(base.featureIds.length + 1),
    xx: new Float64Array(total),
    yy: new Float64Array(total),
  };
  let cursor = 0;
  let row = 0;
  for (const layer of layers) {
    if (layer.geometry_type !== 'point') throw new TypeError('Incompatible point layer');
    shapes.xx.set(layer.shapes.xx, cursor);
    shapes.yy.set(layer.shapes.yy, cursor);
    for (let i = 1; i < layer.shapes.featureOffsets.length; i++)
      shapes.featureOffsets[++row] = cursor + layer.shapes.featureOffsets[i];
    cursor += layer.shapes.xx.length;
  }
  return { ...base, geometry_type: 'point', shapes };
}

function concatenatePaths(base: DataLayerBase, layers: PathLayer[]): DataLayer {
  let parts = 0;
  let refs = 0;
  for (const layer of layers) {
    parts = checkedOffset(parts + layer.shapes.partOffsets.length - 1);
    refs = checkedOffset(refs + layer.shapes.arcIds.length);
  }
  const shapes: PathShapes = {
    featureOffsets: new Uint32Array(base.featureIds.length + 1),
    partOffsets: new Uint32Array(parts + 1),
    arcIds: new Int32Array(refs),
  };
  let row = 0;
  let part = 0;
  let ref = 0;
  for (const { shapes: input } of layers) {
    const start = part;
    for (let i = 1; i < input.featureOffsets.length; i++)
      shapes.featureOffsets[++row] = start + input.featureOffsets[i];
    for (let i = 1; i < input.partOffsets.length; i++)
      shapes.partOffsets[++part] = ref + input.partOffsets[i];
    shapes.arcIds.set(input.arcIds, ref);
    ref += input.arcIds.length;
  }
  return { ...base, geometry_type: layers[0].geometry_type, shapes };
}

export function combineLayers(
  dataset: VectorDataset,
  target: { sourceId: string; layerId: string; name: string },
): DataLayer {
  const { layers } = dataset;
  const first = layers[0];
  if (
    layers.length < 2 ||
    layers.some(
      (layer) => layer.geometry_type !== first.geometry_type || layer.layout !== first.layout,
    )
  )
    throw new TypeError('Merge needs two or more compatible layers');
  const { fields, maps } = collectFields(layers);
  const records: Record<string, unknown>[] = [];
  const lineage = [];
  const ids: FeatureId[] = [];
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i];
    const mapping = maps[i];
    const source = layer.data?.getRecords();
    const start = ids.length;
    for (let row = 0; row < layer.featureIds.length; row++) {
      const record = source?.[row] ?? {};
      const values: Array<[string, unknown]> = [];
      for (const key of Object.keys(record)) {
        const name = mapping.get(key);
        if (!name) throw new RangeError('Missing source field mapping');
        values.push([name, record[key]]);
      }
      records.push(Object.fromEntries(values));
      ids.push(checkedOffset(ids.length + 1));
    }
    lineage.push({
      sourceId: layer.sourceId,
      dataLayerId: layer.id,
      featureIds: Array.from(layer.featureIds),
      outputStart: start,
      fieldNames: Object.fromEntries(mapping),
    });
  }
  const base: DataLayerBase = {
    id: target.layerId,
    sourceId: target.sourceId,
    name: target.name,
    layout: 'XY',
    featureIds: ids,
    data: createDataTable(structuredClone(records)),
    fields: structuredClone(fields),
    metadata: { lineage, featureIdHighWater: ids.length },
  };
  if (first.geometry_type === 'table') return { ...base, geometry_type: 'table', shapes: null };
  if (first.geometry_type === 'point') return concatenatePoints(base, layers);
  const paths = layers.filter(
    (layer): layer is PathLayer =>
      layer.geometry_type === 'polygon' || layer.geometry_type === 'polyline',
  );
  return concatenatePaths(base, paths);
}
