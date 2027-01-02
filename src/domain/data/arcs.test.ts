import { expect, it } from 'vitest';
import { createArcCollection, moveArcVertex, findArcIdForVertex } from './arcs';

it('keeps interior, expansion and shrinking bounds equal to a fresh scan across tied extrema', () => {
  const arc = createArcCollection(
    Uint32Array.of(0, 2, 6),
    Float64Array.of(4, 5, -5, 1, 1, 0, 4, 4),
    Float64Array.of(1, 1, 0, 0, 1, 3, 4, 4),
    new Float64Array(8),
  );
  const move = (index: number, x: number, y: number) => {
    moveArcVertex(arc, 2, index, x, y);
    const reference = createArcCollection(arc.nn, arc.xx, arc.yy);
    expect(arc.bb).toEqual(reference.bb);
  };
  move(4, 1.4, 2);
  expect(arc.zz).toBeUndefined();
  move(2, -10, 9);
  move(2, 0, 1);
  move(7, 1, -1);
  move(6, -2, 1);
  let seed = 642;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let i = 0; i < 1024; i++) move(2 + (random() % 6), (random() % 11) - 5, (random() % 11) - 5);
});

it('rejects a wrong arc or non-finite coordinate before changing any column', () => {
  const arc = createArcCollection(
    Uint32Array.of(2, 2),
    Float64Array.of(-3, 2, 4, 6),
    Float64Array.of(4, 5, 6, 7),
    new Float64Array(4),
  );
  const original = structuredClone(arc);
  for (const [id, index, x, y] of [
    [0, 2, 1, 1],
    [1, 1, 1, 1],
    [-1, 1, 1, 1],
    [2, 2, 1, 1],
    [1, 2.2, 1, 1],
    [1, 2, Infinity, 1],
    [1, 2, 1, NaN],
  ]) {
    expect(() => moveArcVertex(arc, id, index, x, y)).toThrow(RangeError);
    expect(arc).toEqual(original);
  }
  moveArcVertex(arc, 1, 3, 6, 7);
  expect(arc).toEqual(original);
});

it('resolves half-open vertex ranges across empty arcs and adjacent column boundaries', () => {
  const data = { ii: Uint32Array.of(0, 2, 2, 5), nn: Uint32Array.of(2, 0, 3, 0) };
  expect([-1, 0, 1, 2, 4, 5].map((id) => findArcIdForVertex(id, data))).toEqual([
    -1, 0, 0, 2, 2, -1,
  ]);
  expect(findArcIdForVertex(0, { ii: [], nn: [] })).toBe(-1);
  expect(findArcIdForVertex(NaN, data)).toBe(-1);
  expect(findArcIdForVertex(1.5, data)).toBe(-1);
});
