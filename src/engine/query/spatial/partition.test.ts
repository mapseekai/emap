import { expect, it, vi } from 'vitest';
import type { DataLayer, VectorDataset } from '../../../domain/data/dataset';
import * as columns from './columns';
import { FeaturePartition } from './partition';

it.each([true, false])('keeps unaligned chunk bounds exact after moves (ordered=%s)', (ordered) => {
  const count = ordered ? 265_000 : 1025;
  const featureOffsets = Uint32Array.from({ length: count + 1 }, (_, row) => row);
  // Force an isolated, full-budget feature between two partial runs.
  if (ordered) for (let i = 46; i <= count; i++) featureOffsets[i] += 262_143;
  const xx = new Float64Array(featureOffsets[count]);
  const yy = new Float64Array(xx.length);
  for (let row = 0; row < count; row++)
    xx.fill((17 * row) % count, featureOffsets[row], featureOffsets[row + 1]);
  const layer: DataLayer = {
    id: 'points',
    sourceId: 's',
    name: 'points',
    layout: 'XY',
    geometry_type: 'point',
    featureIds: Uint32Array.from({ length: count }, (_, row) => row),
    shapes: { featureOffsets, xx, yy },
  };
  const dataset: VectorDataset = { kind: 'vector', id: 's', name: 's', info: {}, layers: [layer] };
  const layout = new FeaturePartition(dataset, layer, ordered, true);
  const id = layout.offsets.findIndex(
    (start, i) => start % 16 !== 0 && layout.offsets[i + 1] - start > 32,
  );
  expect(id).toBeGreaterThan(0);
  const start = layout.offsets[id];
  const end = layout.offsets[id + 1];
  const row = layout.order[start + 20];
  const next = { ...layer, shapes: { ...layer.shapes, xx: xx.slice() } };
  const updated = { ...dataset, layers: [next] };
  const query: columns.Box = [-100, 0, -100, 0];
  for (const x of [-100, 7]) {
    next.shapes.xx[featureOffsets[row]] = x;
    const read = vi.spyOn(columns, 'featureBox');
    try {
      layout.update(updated, next, [row]);
      if (ordered) expect(read.mock.calls.length).toBeLessThanOrEqual(16 + 30);
    } finally {
      read.mockRestore();
    }
    const xs = Array.from(
      layout.order.subarray(start, end),
      (member) => columns.featureBox(next, undefined, member)[0],
    );
    expect([...layout.boxes.subarray(id * 4, id * 4 + 4)]).toEqual([
      Math.min(...xs),
      0,
      Math.max(...xs),
      0,
    ]);
    expect(layout.visible(query)).toEqual(x < 0 ? [id] : []);
    expect(layout.search(updated, next, query)).toEqual(x < 0 ? [row] : []);
  }
});
