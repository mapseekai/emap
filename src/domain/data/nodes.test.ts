import { expect, it } from 'vitest';
import { createArcCollection } from './arcs';
import type { VectorDataset } from './dataset';
import { createNodeIndex } from './nodes';

function segments(points: readonly (readonly [number, number])[]): VectorDataset {
  const count = points.length / 2;
  return {
    id: 's',
    kind: 'vector',
    name: 'segments',
    info: {},
    arcs: createArcCollection(
      new Uint32Array(count).fill(2),
      Float64Array.from(points, (p) => p[0]),
      Float64Array.from(points, (p) => p[1]),
    ),
    layers: [
      {
        sourceId: 's',
        id: 'linework',
        name: 'linework',
        layout: 'XY',
        geometry_type: 'polyline',
        featureIds: ['one'],
        shapes: {
          featureOffsets: Uint32Array.of(0, 1),
          partOffsets: Uint32Array.of(0, count),
          arcIds: Int32Array.from({ length: count }, (_, i) => ~i),
        },
      },
    ],
  };
}

it('matches exact Float64 endpoint groups including signed zero, near matches and repeated points', () => {
  const input: [number, number][] = [
    [0, -0],
    [-0, 0],
    [0, Number.MIN_VALUE],
    [1, 2],
    [1, 2 + 2 * Number.EPSILON],
    [1, 2],
  ];
  for (let i = 0; i < 3200; i++) input.push([i % 127, (i % 11) - 4]);
  const index = createNodeIndex(segments(input));
  const expected = new Map<string, number[]>();
  input.forEach(([x, y], i) => {
    const key = x + ',' + y;
    const group = expected.get(key) ?? [];
    group.push(i);
    expected.set(key, group);
  });
  for (const ids of expected.values()) {
    const seen: number[] = [];
    index.forEachEndpoint(ids[0], (id) => seen.push(id));
    expect(seen.sort((a, b) => a - b)).toEqual(ids);
  }
});

it('detects a corrupt cycle instead of following it indefinitely', () => {
  const index = createNodeIndex(
    segments([
      [0, 0],
      [1, 1],
      [0, 0],
      [2, 2],
    ]),
  );
  index.next[2] = 2;
  expect(() => index.forEachEndpoint(0, () => {})).toThrow('Corrupt');
  index.invalidate();
  expect(() => index.forEachEndpoint(1, () => {})).toThrow('Stale');
});

it('preflights all connected endpoints before changing the first arc', () => {
  const data = segments([
    [0, 0],
    [1, 1],
    [0, 0],
    [2, 2],
  ]);
  const index = createNodeIndex(data);
  const arcs = data.arcs!;
  const before = arcs.bb.slice();
  arcs.nn[1] = 1;
  expect(() => index.move(0, 4, -3)).toThrow('Invalid endpoint');
  expect([arcs.xx[0], arcs.yy[0]]).toEqual([0, 0]);
  expect(arcs.bb).toEqual(before);
});

it('remeasures both ends of a closed arc and the attached segment', () => {
  const data = segments([
    [0, 0],
    [0, 0],
    [0, 0],
    [2, 2],
  ]);
  createNodeIndex(data).move(1, 1, -3);
  const arcs = data.arcs!;
  expect(Array.from(arcs.xx)).toEqual([1, 1, 1, 2]);
  expect(Array.from(arcs.yy)).toEqual([-3, -3, -3, 2]);
  expect(Array.from(arcs.bb)).toEqual([1, -3, 1, -3, 1, -3, 2, 2]);
});
