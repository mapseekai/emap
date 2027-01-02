import { expect, it, vi } from 'vitest';
import { markParsedRows, storedBytes } from './size';

it('charges the same bytes for freshly parsed rows and strict object input', () => {
  const rows = [
    { i: 1, label: '位置 🌏', value: false, missing: null },
    { i: 2, bounds: [12.25, 42], attrs: { tags: ['二', 8, null] } },
    { ['__proto__']: 'name', other: [{ id: 2 }, { id: 1 }] },
    {},
  ];
  const expected = storedBytes(rows);
  const parsed: Record<string, unknown>[] = JSON.parse(JSON.stringify(rows));
  markParsedRows(parsed);
  expect(storedBytes(parsed)).toBe(expected);
  const read = vi.fn();
  Object.defineProperty(parsed[0], 'label', { get: read, enumerable: true });
  expect(() => storedBytes(parsed)).toThrow('Expected stored source values');
  expect(read).not.toHaveBeenCalled();
});

it('rejects accessors and cycles before reading an external record', () => {
  const read = vi.fn();
  const row = Object.defineProperty({}, 'id', { get: read, enumerable: true });
  expect(() => storedBytes([row])).toThrow('Expected stored source values');
  expect(read).not.toHaveBeenCalled();
  const cycle: unknown[] = [];
  cycle.push(cycle);
  expect(() => storedBytes([{ cycle }])).toThrow('Cyclic source data');
});
