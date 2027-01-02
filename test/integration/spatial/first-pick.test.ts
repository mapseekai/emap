import { expect, it } from 'vitest';
import { createArcCollection, refreshArcBounds } from '../../../src/domain/data/arcs';
import { usageBytes } from '../../../src/domain/data/arc-usage';
import type { DataLayer, VectorDataset } from '../../../src/domain/data/dataset';
import { DatasetSpatialIndex } from '../../../src/engine/query/spatial/dataset-index';
import { incidence, nodeBytes } from '../../../src/engine/query/spatial/incidence';

function sharedGrid() {
  const width = 400,
    height = 250,
    count = width * height;
  const east = (x: number, y: number) => y * width + x;
  const north = (x: number, y: number) => (height + 1) * width + y * (width + 1) + x;
  const size = north(0, height);
  const xx = new Float64Array(size * 2),
    yy = new Float64Array(size * 2);
  const x = (value: number) => (value - 200) / 8,
    y = (value: number) => (value - 125) / 8;
  for (let j = 0; j <= height; j++)
    for (let i = 0; i <= width; i++) {
      if (i < width) {
        const a = 2 * east(i, j);
        xx[a] = x(i);
        yy[a] = y(j);
        xx[a + 1] = x(i + 1);
        yy[a + 1] = y(j);
      }
      if (j < height) {
        const b = 2 * north(i, j);
        xx[b] = x(i);
        yy[b] = y(j);
        xx[b + 1] = x(i);
        yy[b + 1] = y(j + 1);
      }
    }
  const arcIds = new Int32Array(count * 4);
  for (let row = 0; row < count; row++) {
    const i = row % width,
      j = Math.floor(row / width);
    arcIds.set([north(i, j), east(i, j + 1), ~north(i + 1, j), ~east(i, j)], 4 * row);
  }
  const layer: DataLayer = {
    id: 'grid',
    sourceId: 'data',
    name: 'grid',
    layout: 'XY',
    geometry_type: 'polygon',
    featureIds: Uint32Array.from({ length: count }, (_, i) => i),
    shapes: {
      featureOffsets: Uint32Array.from({ length: count + 1 }, (_, i) => i),
      partOffsets: Uint32Array.from({ length: count + 1 }, (_, i) => 4 * i),
      arcIds,
    },
  };
  const arcs = createArcCollection(new Uint32Array(size).fill(2), xx, yy);
  const dataset: VectorDataset = {
    id: 'world',
    kind: 'vector',
    name: 'grid',
    info: {},
    layers: [layer],
    arcs,
  };
  return { dataset, layer, arcs };
}

it('matches full topology in both directions at the edges and interior of a 100k grid', () => {
  const { dataset, layer, arcs } = sharedGrid();
  const index = new DatasetSpatialIndex(dataset);
  index.partition(layer);
  const full = { ...dataset };
  const candidates = (x: number, y: number) => {
    const nearby = index.endpointCandidates(x, y);
    return Array.isArray(nearby) ? nearby.concat(nearby).reverse() : new Map([...nearby].reverse());
  };
  const count = arcs.nn.length * 2;
  for (let i = 0; i < 513; i++) {
    const endpointId = i === 512 ? count - 1 : (i * 40423) % count;
    const target = { datasetId: dataset.id, generation: 'v1', topologyRevision: 0, endpointId };
    const local = incidence(dataset, target, { candidates });
    const reference = incidence(full, target);
    expect(local.features).toEqual(reference.features);
    expect([...local.vertices]).toEqual([...reference.vertices]);
    expect(local.rows).toEqual(reference.rows);
  }
  expect(nodeBytes(dataset)).toBe(0);
  expect(usageBytes(dataset)).toBe(0);
  expect(nodeBytes(full)).toBe(count * 4);
});

it('picks local geometry through an existing render partition, then drops dirty leaves and respects stale generations', () => {
  const { dataset, layer, arcs } = sharedGrid();
  const index = new DatasetSpatialIndex(dataset);
  const start = performance.now();
  const layout = index.partition(layer);
  const visible = layout.visible([-1.5, -1, 1.5, 1]);
  const prepared = performance.now() - start;
  const begin = performance.now();
  let total = 0,
    checksum = 0;
  for (let i = 0; i < 512; i++) {
    const row = 400 * (119 + (i % 11)) + 191 + ((i * 7) % 18);
    if (row % 64 === 13) continue;
    const hits = index.pick(
      layer,
      ((row % 400) + 0.5 - 200) / 8,
      (Math.floor(row / 400) + 0.5 - 125) / 8,
      4 / 320,
    );
    if (hits.length !== 1 || hits[0].row !== row) throw new Error('Incorrect pick at ' + row);
    total++;
    checksum += row;
  }
  const elapsed = performance.now() - begin;
  console.info(
    JSON.stringify({ prepared, elapsed, total, checksum, visible, stats: index.stats() }),
  );
  expect(total).toBe(503);
  expect(checksum).toBe(25043101);
  expect(index.stats().featureBytes).toBeLessThan(1024 * 1024);
  const shared = 125 * 400 + 192;
  const prior = index.search(layer, [-1.25, 0, -0.5, 1]);
  expect(prior.length).toBeGreaterThan(0);
  arcs.xx[arcs.ii[shared]] = 160;
  refreshArcBounds(arcs, shared);
  index.update(dataset, { arcs: [shared] });
  expect(index.search(layer, [160, 0, 160, 0])).toEqual([shared - 400, shared]);
  const cold = new DatasetSpatialIndex(dataset, { spatial: false });
  expect(index.search(layer, [-1.25, 0, -0.5, 1])).toEqual(cold.search(layer, [-1.25, 0, -0.5, 1]));
  index.dispose();
  expect(index.stats().bytes).toBe(0);
  cold.dispose();
});
