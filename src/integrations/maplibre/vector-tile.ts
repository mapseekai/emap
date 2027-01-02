import { PbfReader } from 'pbf';
import { createArcCollection } from '../../domain/data/arcs';
import { createDataTable } from '../../domain/data/table';
import type { VectorDataset, XY } from '../../domain/data/dataset';
import type { VectorLayerSpecification } from '../../domain/style/specification';

type Field = readonly [number, number];

function* fields(pbf: PbfReader): Generator<Field> {
  while (pbf.pos < pbf.length) {
    const field = pbf.readVarint();
    const wire = field & 7;
    if (field < 8 || field > 0xffffffff || ![0, 1, 2, 5].includes(wire))
      throw new Error('Invalid vector tile wire type');
    const start = pbf.pos;
    yield [field >>> 3, wire];
    if (pbf.pos === start) pbf.skip(field);
    if (pbf.pos <= start || pbf.pos > pbf.length) throw new Error('Truncated vector tile field');
  }
}

function value(bytes: Uint8Array): unknown {
  const reader = new PbfReader(bytes);
  for (const [key, wire] of fields(reader)) {
    if (key === 1 && wire === 2) return reader.readString();
    if (key === 2 && wire === 5) return reader.readFloat();
    if (key === 3 && wire === 1) return reader.readDouble();
    if (key === 4 && wire === 0) return reader.readVarint(true);
    if (key === 5 && wire === 0) return reader.readVarint();
    if (key === 6 && wire === 0) return reader.readSVarint();
    if (key === 7 && wire === 0) return reader.readBoolean();
  }
  return null;
}

/** Produces a private display-only native layer. Signed geometry cursors accumulate across all parts of a feature. */
export function decodeVectorTile(
  bytes: Uint8Array,
  spec: VectorLayerSpecification,
  project: (u: number, v: number) => XY,
): VectorDataset | undefined {
  const tile = new PbfReader(bytes);
  const expected = spec.type === 'circle' ? 1 : spec.type === 'line' ? 2 : 3;
  const name = spec['source-layer'];
  if (!name) throw new Error('A vector tile requires source-layer');
  for (const [key, wire] of fields(tile)) {
    if (key !== 3 || wire !== 2) continue;
    const layer = new PbfReader(tile.readBytes());
    const features: Uint8Array[] = [],
      keys: string[] = [],
      values: unknown[] = [];
    let layerName = '',
      extent = 4096;
    for (const [field, kind] of fields(layer)) {
      if (field === 1 && kind === 2) layerName = layer.readString();
      if (field === 2 && kind === 2) features.push(layer.readBytes());
      if (field === 3 && kind === 2) keys.push(layer.readString());
      if (field === 4 && kind === 2) values.push(value(layer.readBytes()));
      if (field === 5 && kind === 0) extent = layer.readVarint();
      if (features.length > 100000 || keys.length > 65536 || values.length > 131072)
        throw new RangeError('Vector tile record budget exceeded');
    }
    if (layerName !== name) continue;
    if (!Number.isSafeInteger(extent) || extent < 1 || extent > 2 ** 24)
      throw new RangeError('Invalid tile extent');
    const xx: number[] = [],
      yy: number[] = [],
      offsets = [0],
      lengths: number[] = [];
    const records: Record<string, unknown>[] = [];
    for (const feature of features) {
      const reader = new PbfReader(feature);
      let tags: Uint8Array | undefined,
        commands: Uint8Array | undefined,
        kind = 0;
      for (const [field, wire] of fields(reader)) {
        if (field === 2 && wire === 2) tags = reader.readBytes();
        if (field === 3 && wire === 0) kind = reader.readVarint();
        if (field === 4 && wire === 2) commands = reader.readBytes();
      }
      if (!commands || kind !== expected) continue;
      const record: Record<string, unknown> = {};
      if (tags) {
        const indices = new PbfReader(tags);
        while (indices.pos < indices.length) {
          const name = keys[indices.readVarint()],
            offset = indices.readVarint();
          if (name === undefined || offset >= values.length || indices.pos > indices.length)
            throw new Error('Invalid tile attribute');
          Object.defineProperty(record, name, {
            value: values[offset],
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
      }
      const geometry = new PbfReader(commands);
      let x = 0,
        y = 0,
        start = -1;
      const size = () => (kind === 1 ? xx.length : lengths.length);
      const before = size();
      while (geometry.pos < geometry.length) {
        const command = geometry.readVarint(),
          code = command & 7,
          count = command >>> 3;
        if (!count || command > 0xffffffff) throw new Error('Invalid vector tile command count');
        if (code === 7) {
          if (kind !== 3 || count !== 1 || start < 0 || xx.length - start < 3)
            throw new Error('Invalid polygon closure');
          xx.push(xx[start]);
          yy.push(yy[start]);
          lengths.push(xx.length - start);
          start = -1;
          continue;
        }
        if (
          (code !== 1 && code !== 2) ||
          count * 2 > geometry.length - geometry.pos ||
          xx.length + count > 524288
        )
          throw new RangeError('Invalid or oversized vector tile path');
        if (kind === 1 && code !== 1) throw new Error('Invalid point command');
        if (kind !== 1 && code === 1) {
          if (count !== 1 || (kind === 3 && start >= 0)) throw new Error('Unexpected move command');
          if (start >= 0) lengths.push(xx.length - start);
          start = xx.length;
        }
        if (kind !== 1 && start < 0) throw new Error('Path must start with a move');
        for (let j = 0; j < count; j++) {
          x += geometry.readSVarint();
          y += geometry.readSVarint();
          if (
            Math.abs(x) > extent * 64 ||
            Math.abs(y) > extent * 64 ||
            geometry.pos > geometry.length
          )
            throw new RangeError('Invalid tile coordinate');
          const [u, v] = project(x / extent, y / extent);
          xx.push(u);
          yy.push(v);
        }
      }
      if (start >= 0) {
        if (kind !== 2 || xx.length - start < 2) throw new Error('Incomplete vector tile part');
        lengths.push(xx.length - start);
      }
      if (before === size()) continue;
      records.push(record);
      offsets.push(size());
    }
    if (!records.length) return;
    const base = {
      id: name,
      name,
      sourceId: spec.source,
      featureIds: records.map((_row, id) => id),
      layout: 'XY' as const,
      data: createDataTable(records),
    };
    const dataset: VectorDataset = {
      kind: 'vector',
      id: spec.source,
      name: spec.source,
      layers: [],
      info: { format: 'mvt' },
    };
    const featureOffsets = Uint32Array.from(offsets);
    if (expected === 1)
      dataset.layers.push({
        ...base,
        geometry_type: 'point',
        shapes: { featureOffsets, xx: Float64Array.from(xx), yy: Float64Array.from(yy) },
      });
    else {
      dataset.arcs = createArcCollection(
        Uint32Array.from(lengths),
        Float64Array.from(xx),
        Float64Array.from(yy),
      );
      dataset.layers.push({
        ...base,
        geometry_type: expected === 3 ? 'polygon' : 'polyline',
        shapes: {
          featureOffsets,
          partOffsets: Uint32Array.from({ length: lengths.length + 1 }, (_, id) => id),
          arcIds: Int32Array.from({ length: lengths.length }, (_, id) => id),
        },
      });
    }
    return dataset;
  }
}
