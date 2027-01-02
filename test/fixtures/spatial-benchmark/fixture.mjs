import { createArcCollection } from '../../../src/domain/data/arcs';
import { validateVectorDataset } from '../../../src/domain/data/validate';

/** Encodes path layers whose rows each contain one part with the same reference count. */
export function layer(id, geometry, ids, width) {
  const rows = ids.length / width;
  return {
    id,
    sourceId: id,
    name: id,
    layout: 'XY',
    geometry_type: geometry,
    featureIds: Uint32Array.from({ length: rows }, (_, i) => rows - i + 100),
    shapes: {
      featureOffsets: Uint32Array.from({ length: rows + 1 }, (_, i) => i),
      partOffsets: Uint32Array.from({ length: rows + 1 }, (_, i) => i * width),
      arcIds: ids,
    },
  };
}

/** Produces one million short arcs plus a long crossing, a closed arc and an empty slot. */
export function fixture(rows) {
  const count = rows * 10;
  const nn = new Uint32Array(count + 3).fill(2);
  const longVertices = 65537;
  nn[count] = longVertices;
  nn[count + 1] = 5;
  nn[count + 2] = 0;
  const xx = new Float64Array(count * 2 + longVertices + 5);
  const yy = new Float64Array(xx.length);
  const ids = new Int32Array(count);
  const x = [0, 0, 1, 2, 3, 4, 4, 3, 2, 1, 0];
  const y = [0, 4, 4, 4, 4, 4, 0, 0, 0, 0, 0];
  let state = 0x51ed;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  for (let row = 0; row < rows; row++) {
    const spacing = row < rows * 0.8 ? 4 : 24;
    const left = (row % 500) * spacing;
    const bottom = Math.floor(row / 500) * spacing;
    for (let edge = 0; edge < 10; edge++) {
      const id = row * 10 + edge;
      const reversed = random() < 0.5 || id === 0;
      ids[id] = reversed ? ~id : id;
      const start = 2 * id + Number(reversed);
      const end = 2 * id + Number(!reversed);
      xx[start] = left + x[edge];
      xx[end] = left + x[edge + 1];
      yy[start] = bottom + y[edge];
      yy[end] = bottom + y[edge + 1];
    }
  }
  for (let i = 0; i < longVertices; i++) {
    const fraction = i / (longVertices - 1);
    xx[2 * count + i] = 12000 * fraction;
    yy[2 * count + i] = 4800 * fraction;
  }
  xx.set([-4, -4, -2, -2, -4], 2 * count + longVertices);
  yy.set([-4, -2, -2, -4, -4], 2 * count + longVertices);
  const area = layer('tiles', 'polygon', ids, 10);
  const lines = layer('roads', 'polyline', Int32Array.of(count, ~(count + 1)), 1);
  const arcs = createArcCollection(nn, xx, yy);
  const data = {
    kind: 'vector',
    id: 'cells',
    name: 'cells',
    info: {},
    layers: [area, lines],
    arcs,
  };
  validateVectorDataset(data);
  const views = [];
  for (let i = 0; i < 40; i++) {
    const a = Math.floor(random() * 1980);
    const b = Math.floor(random() * Math.max(4, (rows / 500) * 3.15));
    const c = Math.floor(random() * 11900);
    const d = Math.floor((0.8 + random() * 0.2) * Math.ceil(rows / 500)) * 24;
    views.push([
      [a, b, a + 12, b + 8],
      [c, d, c + 80, d + 40],
    ]);
  }
  return { data, area, views };
}

/** Scans all full-resolution boxes without using the production intersection predicates. */
export function expected(data, area, box, features) {
  const [west, south, east, north] = box;
  const { nn, bb } = data.arcs;
  const ids = [];
  if (!features) {
    for (let id = 0; id < nn.length; id++) {
      const i = id * 4;
      if (nn[id] && bb[i + 2] >= west && bb[i + 3] >= south && bb[i] <= east && bb[i + 1] <= north)
        ids.push(id);
    }
    return ids;
  }
  for (let row = 0; row < area.featureIds.length; row++) {
    // Each generated polygon has a fixed block of ten consecutive physical arcs.
    const first = row * 40;
    let left = Infinity,
      bottom = Infinity,
      right = -Infinity,
      top = -Infinity;
    for (let i = first; i < first + 40; i += 4) {
      left = Math.min(left, bb[i]);
      bottom = Math.min(bottom, bb[i + 1]);
      right = Math.max(right, bb[i + 2]);
      top = Math.max(top, bb[i + 3]);
    }
    if (left <= east && bottom <= north && right >= west && top >= south) ids.push(row);
  }
  return ids;
}
