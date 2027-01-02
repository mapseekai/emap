import { describe, expect, it } from 'vitest';
import type { FieldSchema } from './dataset';
import { inferFields } from './table';
import { validateFields } from './validate';

describe('sparse attributes', () => {
  it('checks populated cells without probing every absent column on every feature', () => {
    const rows = Array.from({ length: 256 }, (_, id) => ({ id, ['zone' + id]: id }));
    const schema = inferFields(rows);
    let probes = 0;
    const observed = rows.map(
      (row) =>
        new Proxy(row, {
          getOwnPropertyDescriptor(target, property) {
            probes++;
            return Reflect.getOwnPropertyDescriptor(target, property);
          },
        }),
    );
    validateFields(schema, observed);
    expect(probes).toBeLessThanOrEqual(rows.length * 4);
    const last: Record<string, unknown> = rows[255];
    last.zone255 = 'not a number';
    expect(() => validateFields(schema, rows)).toThrow('Invalid field zone255');
  });

  it('enforces required values and validates non-enumerable and special own keys only', () => {
    const schema: FieldSchema[] = [
      { name: 'id', type: 'int32', nullable: false },
      { name: 'constructor', type: 'string' },
      { name: '__proto__', type: 'int32' },
      { name: 'hidden', type: 'boolean', nullable: true },
    ];
    const valid = [{ id: 1 }, { id: 2, ['__proto__']: 7, hidden: null }];
    validateFields(schema, valid);
    const inherited = Object.setPrototypeOf({ id: 3 }, { hidden: 7 });
    validateFields(schema, [inherited]);
    const extra = Object.defineProperty({ id: 4 }, 'hidden', { value: 7 });
    expect(() => validateFields(schema, [extra])).toThrow('Invalid field hidden');
    expect(() => validateFields(schema, [{ id: 2, ['__proto__']: false }])).toThrow(
      'Invalid field __proto__',
    );
    expect(() => validateFields(schema, [{ id: 2, constructor: null }, {}])).toThrow(
      'Missing required field id',
    );
    expect(() => validateFields(schema, [Object.setPrototypeOf({}, { id: 5 })])).toThrow(
      'Missing required field id',
    );
    expect(() => validateFields([...schema, schema[1]], [])).toThrow('duplicate field');
    expect(() =>
      validateFields([{ name: 'rate', type: 'float64', defaultValue: 'five' }], []),
    ).toThrow('Invalid field rate');
  });
});
