import { expect, it } from 'vitest';
import { decodePage, encodePage } from './page-codec';

it('round-trips sparse values, scalar tags and owned slices of native columns', () => {
  const backing = Uint32Array.of(91, 1, 2, 92);
  const sparse = new Array<unknown>(3);
  sparse[1] = undefined;
  sparse[2] = null;
  const value = {
    sparse,
    column: backing.subarray(1, 3),
    nested: [
      { timestamp: new Date(0), id: 9007199254740993n, values: [-0, NaN, Infinity, -Infinity] },
    ],
  };
  const bytes = encodePage(value);
  backing.fill(0);
  const copy = decodePage(bytes) as typeof value;
  bytes.fill(0);
  expect(copy.column).toEqual(Uint32Array.of(1, 2));
  expect(copy.column.buffer.byteLength).toBe(8);
  expect(copy.sparse).toStrictEqual(sparse);
  expect(copy.nested).toStrictEqual(value.nested);
});

it('rejects incomplete or extra data instead of returning a partial column', () => {
  const bytes = encodePage({ data: Int32Array.of(91) });
  expect(() => decodePage(bytes.subarray(0, 3))).toThrow();
  expect(() => decodePage(bytes.subarray(0, 6))).toThrow();
  expect(() => decodePage(bytes.subarray(0, -1))).toThrow();
  const enlarged = new Uint8Array(bytes.length + 1);
  enlarged.set(bytes);
  expect(() => decodePage(enlarged)).toThrow();
});
