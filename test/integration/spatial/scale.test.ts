import { expect, it } from 'vitest';
import { createArcCollection } from '../../../src/domain/data/arcs';
import type { DataLayer, VectorDataset } from '../../../src/domain/data/dataset';
import { type Box, DatasetSpatialIndex } from '../../../src/engine/query/spatial/dataset-index';

function sample(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  return {
    n: values.length,
    p50: sorted[Math.ceil(values.length / 2) - 1],
    p95: sorted[Math.ceil(values.length * 0.95) - 1],
  };
}

it('matches exact scan for a million short arcs and 100k closed polygons', () => {
  const rows = 100000,
    size = rows * 10;
  const nn = new Uint32Array(size).fill(2),
    xx = new Float64Array(size * 2),
    yy = new Float64Array(size * 2);
  const xRing = [0, 0, 0, 0, 1, 2, 3, 3, 2, 1, 0],
    yRing = [0, 1, 2, 3, 3, 3, 3, 0, 0, 0, 0];
  for (let row = 0; row < rows; row++) {
    const x = (row % 500) * 4,
      y = Math.floor(row / 500) * 4;
    for (let p = 0; p < 10; p++) {
      const start = 2 * (10 * row + p);
      xx[start] = x + xRing[p];
      xx[start + 1] = x + xRing[p + 1];
      yy[start] = y + yRing[p];
      yy[start + 1] = y + yRing[p + 1];
    }
  }
  const arcs = createArcCollection(nn, xx, yy);
  const layer: DataLayer = {
    id: 'area',
    name: 'area',
    sourceId: 'grid',
    geometry_type: 'polygon',
    layout: 'XY',
    featureIds: Uint32Array.from({ length: rows }, (_, i) => i),
    shapes: {
      featureOffsets: Uint32Array.from({ length: rows + 1 }, (_, i) => i),
      partOffsets: Uint32Array.from({ length: rows + 1 }, (_, i) => i * 10),
      arcIds: Int32Array.from({ length: size }, (_, i) => i),
    },
  };
  const dataset: VectorDataset = {
    kind: 'vector',
    id: 'grid',
    name: 'grid',
    info: {},
    layers: [layer],
    arcs,
  };
  const grouped = new DatasetSpatialIndex(dataset);
  const scan = new DatasetSpatialIndex(dataset, { grouped: false, spatial: false });
  const first = performance.now();
  grouped.searchArcs([0, 0, 1, 1]);
  const arcBuild = performance.now() - first;
  const features = performance.now();
  grouped.search(layer, [0, 0, 1, 1]);
  const rowBuild = performance.now() - features;
  const scans: number[] = [],
    queries: number[] = [];
  let hitCount = 0;
  for (let i = 0; i < 53; i++) {
    const x = (i * 257) % 1994,
      y = (i * 103) % 794,
      box: Box = [x, y, x + 4, y + 4];
    const start = performance.now();
    const expected = scan.searchArcs(box),
      fullRows = scan.search(layer, box);
    const duration = performance.now() - start;
    const at = performance.now();
    const found = grouped.searchArcs(box),
      foundRows = grouped.search(layer, box);
    const elapsed = performance.now() - at;
    expect(found.sort((a, b) => a - b)).toEqual(expected);
    expect(foundRows).toEqual(fullRows);
    hitCount += found.length + foundRows.length;
    if (i >= 3) {
      scans.push(duration);
      queries.push(elapsed);
    }
  }
  expect(hitCount).toBeGreaterThan(0);
  const stats = grouped.stats();
  expect(stats.arcBytes).toBeLessThan(7 * size);
  const prepare = grouped.prepareRebuild();
  expect(prepare.publish()).toBe(true);
  grouped.dispose();
  expect(grouped.stats().bytes).toBe(0);
  console.info(
    JSON.stringify({
      rows,
      size,
      hitCount,
      arcBuild,
      rowBuild,
      scan: sample(scans),
      grouped: sample(queries),
      stats,
      released: grouped.stats().bytes,
    }),
  );
}, 30000);
