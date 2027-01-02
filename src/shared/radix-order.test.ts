import { describe, expect, it } from 'vitest';
import { radixOrder } from './radix-order';
describe('stable unsigned radix ordering', () => {
  it('matches comparison sort including ties, sign bit and full uint32 range', () => {
    let state = 1729;
    const values = Uint32Array.from({ length: 65539 }, (_, i) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return i % 4 === 0 ? 0xffffffff : i % 4 === 1 ? 0 : state;
    });
    const before = values.slice();
    const expected = Uint32Array.from(values, (_, i) => i).sort(
      (a, b) => values[a] - values[b] || a - b,
    );
    expect(radixOrder(values)).toEqual(expected);
    expect(values).toEqual(before);
  });
  it('skips constant bytes without reversing ties or changing high-bit order', () => {
    const keys = new Uint32Array([
      0xff001101, 0x00001101, 0xaa001100, 0xaa001101, 0x00001101, 0x80001100,
    ]);
    expect([...radixOrder(keys)]).toEqual([1, 4, 5, 2, 3, 0]);
    expect([...radixOrder(Uint32Array.of(512, 0, 256, 0, 768))]).toEqual([1, 3, 2, 0, 4]);
  });
  it('handles empty, single and identical values without losing their original order', () => {
    for (const values of [
      new Uint32Array(),
      new Uint32Array([7]),
      new Uint32Array(200).fill(0x80000000),
    ])
      expect(radixOrder(values)).toEqual(Uint32Array.from(values, (_, i) => i));
  });
});
