import { expect, it } from 'vitest';
import { encodePages, readGeometryPages, readDatasetPages } from './worker-pages';

it('stops pulling the next batch on the first output budget violation', () => {
  let pulled = 0;
  function* frames() {
    for (const v of ['ok', 'too large'.repeat(40), 'late']) {
      ++pulled;
      yield [v];
    }
  }
  expect(() => encodePages(frames(), 128)).toThrow(/budget/i);
  expect(pulled).toBe(2);
});

it('coalesces small frames, preserves order and rejects incomplete or misrouted payloads', () => {
  const pages = encodePages([[1], [2, 3]], 1024);
  expect(pages).toHaveLength(1);
  expect(readGeometryPages({ geometryType: 'point', pages }).features).toEqual([1, 2, 3]);
  expect(() => readDatasetPages(pages, 'snapshot')).toThrow();
  const first = pages[0]!;
  for (const bad of [first.slice(0, 1), first.slice(0, -1), new Uint8Array(4)])
    expect(() => readGeometryPages({ geometryType: 'point', pages: [bad] })).toThrow();
});
