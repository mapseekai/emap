import { getDefaultMapshaperAdapter } from '../adapter';
import {
  isPathLayer,
  type PathLayer as CodecPathLayer,
} from '../../../shared/types/mapshaper-types';
import mapshaper from '../vendor-esm';
import { arcIndex } from '../../../domain/data/arcs';
import type {
  ArcCollection,
  DataLayer,
  PathShapes,
  VectorDataset,
} from '../../../domain/data/dataset';
import { forEachPartVertex } from '../../../domain/data/geometry';
import { checkedOffset } from '../../../domain/data/validate';
import type {
  MapshaperDataset,
  MapshaperLayer,
  PathShape,
} from '../../../shared/types/mapshaper-types';

import type { TopologyInput, BuiltTopology } from '../../../domain/data/adapters';
type PathLayer = Extract<DataLayer, { geometry_type: 'polyline' | 'polygon' }>;

function decodePaths(shapes: PathShapes): Array<PathShape | null> {
  const { featureOffsets, partOffsets, arcIds } = shapes;
  const rows: Array<PathShape | null> = [];
  for (let row = 0; row < featureOffsets.length - 1; row++) {
    const first = featureOffsets[row];
    const last = featureOffsets[row + 1];
    const shape: PathShape = [];
    for (let part = first; part < last; part++)
      shape.push(Array.from(arcIds.subarray(partOffsets[part], partOffsets[part + 1])));
    rows.push(shape.length ? shape : null);
  }
  return rows;
}

function asMapshaperLayer(layer: DataLayer): MapshaperLayer {
  const target: MapshaperLayer = { id: layer.id, name: layer.name, shapes: null };
  if (layer.data)
    target.data = new mapshaper.internal.DataTable(structuredClone(layer.data.getRecords()));
  if (layer.geometry_type === 'table') return target;
  target.geometry_type = layer.geometry_type;
  if (layer.geometry_type === 'point') {
    const { featureOffsets, xx, yy } = layer.shapes;
    const rows = [];
    for (let row = 0; row < layer.featureIds.length; row++) {
      const points: Array<[number, number]> = [];
      for (let p = featureOffsets[row]; p < featureOffsets[row + 1]; p++)
        points.push([xx[p], yy[p]]);
      rows.push(points.length ? points : null);
    }
    target.shapes = rows;
  } else target.shapes = decodePaths(layer.shapes);
  return target;
}

export function toMapshaperDataset(dataset: VectorDataset): MapshaperDataset {
  const result: MapshaperDataset = {
    layers: dataset.layers.map((layer) => asMapshaperLayer(layer)),
  };
  const arcs = dataset.arcs;
  if (!arcs) return result;
  const mapping = new Int32Array(arcs.nn.length).fill(-1);
  let count = 0;
  let vertices = 0;
  for (const layer of dataset.layers) {
    if (layer.geometry_type !== 'polygon' && layer.geometry_type !== 'polyline') continue;
    for (const id of layer.shapes.arcIds) {
      const arc = arcIndex(id);
      if (arc >= mapping.length) throw new RangeError('Invalid exported arc');
      if (mapping[arc] === -1) {
        mapping[arc] = -2;
        vertices += arcs.nn[arc];
        count++;
      }
    }
  }
  if (!count) return result;
  const nn = new Int32Array(count);
  const xx = new Float64Array(vertices);
  const yy = new Float64Array(vertices);
  const zz = arcs.zz ? new Float64Array(vertices) : undefined;
  let cursor = 0;
  let index = 0;
  for (let arc = 0; arc < mapping.length; arc++) {
    if (mapping[arc] === -1) continue;
    mapping[arc] = index;
    const start = arcs.ii[arc];
    const end = start + arcs.nn[arc];
    nn[index++] = arcs.nn[arc];
    xx.set(arcs.xx.subarray(start, end), cursor);
    yy.set(arcs.yy.subarray(start, end), cursor);
    if (zz && arcs.zz) zz.set(arcs.zz.subarray(start, end), cursor);
    cursor += arcs.nn[arc];
  }
  for (const layer of result.layers) {
    if (layer.geometry_type !== 'polygon' && layer.geometry_type !== 'polyline') continue;
    for (const shape of layer.shapes ?? []) {
      if (!shape) continue;
      for (const part of shape) {
        if (typeof part === 'number') throw new Error('Invalid private part');
        for (let i = 0; i < part.length; i++) {
          const id = part[i];
          const mapped = mapping[arcIndex(id)];
          if (mapped < 0) throw new RangeError('Missing exported arc');
          part[i] = id < 0 ? ~mapped : mapped;
        }
      }
    }
  }
  result.arcs = new mapshaper.internal.ArcCollection(nn, xx, yy);
  if (zz) result.arcs.setThresholds?.(zz);
  return result;
}

export function packPaths(
  layer: CodecPathLayer,
  count: number,
  stableRows?: Uint32Array,
): PathShapes {
  const featureOffsets = stableRows ?? new Uint32Array(count + 1);
  let parts = 0;
  let refs = 0;
  const shapes = layer.shapes;
  for (let row = 0; row < count; row++) {
    const shape = shapes?.[row];
    if (shape) {
      parts = checkedOffset(parts + shape.length);
      for (let i = 0; i < shape.length; i++) refs = checkedOffset(refs + shape[i].length);
    }
    if (stableRows && stableRows[row + 1] !== parts)
      throw new Error('Topology changed the part count');
    if (!stableRows) featureOffsets[row + 1] = parts;
  }
  const partOffsets = new Uint32Array(parts + 1);
  const arcIds = new Int32Array(refs);
  let partIndex = 0;
  let cursor = 0;
  for (let row = 0; row < count; row++) {
    const shape = shapes?.[row];
    if (!shape) continue;
    for (let i = 0; i < shape.length; i++) {
      const part = shape[i];
      for (let j = 0; j < part.length; j++) {
        const id = part[j];
        if (!Number.isInteger(id) || id < -0x80000000 || id > 0x7fffffff)
          throw new RangeError('Invalid directed arc reference');
        arcIds[cursor++] = id;
      }
      partOffsets[++partIndex] = cursor;
    }
  }
  return { featureOffsets, partOffsets, arcIds };
}

function countInput(input: readonly TopologyInput[]): { parts: number; vertices: number } {
  let vertices = 0;
  let parts = 0;
  for (const { layer, arcs } of input) {
    const { arcIds, partOffsets } = layer.shapes;
    if (!arcs && arcIds.length) throw new Error('Missing path coordinates');
    if (!arcs) continue;
    const count = partOffsets.length - 1;
    parts = checkedOffset(parts + count);
    if (parts > 0x80000000) throw new RangeError('Too many paths');
    vertices += count;
    for (const id of arcIds) vertices += arcs.nn[id < 0 ? ~id : id] - 1;
    checkedOffset(vertices);
  }
  return { parts, vertices };
}

function isFlat(layer: PathLayer, arcs: ArcCollection): boolean {
  const { arcIds, partOffsets } = layer.shapes;
  if (arcs.nn.length !== arcIds.length || partOffsets.length !== arcIds.length + 1) return false;
  for (let i = 0; i < arcIds.length; i++) if (arcIds[i] !== i || partOffsets[i] !== i) return false;
  return true;
}

// Raw one-path-per-arc inputs can copy each column in bulk. All cases enter the same vendor builder.
function stagePaths(input: readonly TopologyInput[]) {
  const first = input[0];
  if (input.length === 1 && first.arcs && isFlat(first.layer, first.arcs))
    return { nn: first.arcs.nn.slice(), xx: first.arcs.xx.slice(), yy: first.arcs.yy.slice() };
  const { parts, vertices } = countInput(input);
  const nn = new Uint32Array(parts);
  const xx = new Float64Array(vertices);
  const yy = new Float64Array(vertices);
  let cursor = 0;
  let partIndex = 0;
  const append = (x: number, y: number) => {
    xx[cursor] = x;
    yy[cursor++] = y;
  };
  for (const { layer, arcs } of input) {
    const count = layer.shapes.partOffsets.length - 1;
    if (!arcs && count) throw new Error('Missing path coordinates');
    if (!arcs) continue;
    for (let part = 0; part < count; part++) {
      const start = cursor;
      forEachPartVertex(arcs, layer.shapes, part, append);
      if (cursor - start > 0x7fffffff)
        throw new RangeError('Path vertex count exceeds adapter capacity');
      nn[partIndex++] = cursor - start;
    }
  }
  if (cursor !== vertices || partIndex !== parts) throw new RangeError('Unaligned topology input');
  return { nn, xx, yy };
}

/** The native builder replaces the private arc columns and nested paths together. */
export function buildTopology(
  input: readonly TopologyInput[],
  signal?: AbortSignal,
): BuiltTopology {
  signal?.throwIfAborted();
  const { nn, xx, yy } = stagePaths(input);
  const layers: MapshaperLayer[] = [];
  let partIndex = 0;
  for (const { layer } of input) {
    const { featureOffsets } = layer.shapes;
    const shapes: Array<PathShape | null> = [];
    for (let row = 0; row < layer.featureIds.length; row++) {
      const count = featureOffsets[row + 1] - featureOffsets[row];
      if (count === 0) shapes.push(null);
      else if (count === 1) shapes.push([[partIndex++]]);
      else {
        const shape: PathShape = [];
        for (let i = 0; i < count; i++) shape.push([partIndex++]);
        shapes.push(shape);
      }
    }
    layers.push({ id: layer.id, geometry_type: layer.geometry_type, shapes });
  }
  const dataset: MapshaperDataset = {
    layers,
    arcs: new mapshaper.internal.ArcCollection(new Int32Array(nn.buffer), xx, yy),
  };
  mapshaper.internal.buildTopology(dataset);
  signal?.throwIfAborted();
  const polygons = layers.filter((_, i) => input[i].splitContacts);
  if (polygons.length) {
    getDefaultMapshaperAdapter().splitSelfIntersectingPolygonRings({
      layers: polygons,
      arcs: dataset.arcs,
    });
    signal?.throwIfAborted();
  }
  const raw = dataset.arcs?.getVertexData?.();
  if (!raw) throw new Error('Topology unavailable');
  const arcs = {
    nn:
      raw.nn instanceof Uint32Array
        ? raw.nn
        : new Uint32Array(raw.nn.buffer, raw.nn.byteOffset, raw.nn.length),
    xx: raw.xx,
    yy: raw.yy,
  };
  const shapesByLayer = new Map<string, PathShapes>();
  for (let i = 0; i < layers.length; i++) {
    const { layer } = input[i];
    const built = layers[i];
    if (!isPathLayer(built) || built.shapes?.length !== layer.featureIds.length)
      throw new Error('Topology changed the feature count');
    const shapes = packPaths(
      built,
      layer.featureIds.length,
      input[i].splitContacts ? undefined : layer.shapes.featureOffsets,
    );
    shapesByLayer.set(layer.id, shapes);
  }
  return { arcs, shapesByLayer };
}
