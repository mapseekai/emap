import { it, expect } from 'vitest';
import { createDataTable } from '../../domain/data/table';
import type { DataLayer } from '../../domain/data/dataset';
import { AttributeEdits } from './attributes';

it('copies the table and touched rows once while the original records remain stable', () => {
  const draft = new AttributeEdits();
  const target = { sourceId: 'network', dataLayerId: 'stations' };
  const sharedRow = { n: 1 };
  const data = createDataTable([sharedRow, sharedRow, { n: 3 }]);
  const layer: DataLayer = {
    sourceId: target.sourceId,
    id: target.dataLayerId,
    name: 'stations',
    geometry_type: 'table',
    layout: 'XY',
    shapes: null,
    featureIds: [0, 1, 2],
    fields: [
      { name: 'n', type: 'int32' },
      { name: '__proto__', type: 'string' },
    ],
    data,
  };
  const update = (base: DataLayer, featureId: number, set: Record<string, unknown>) =>
    draft.apply(base, { type: 'attribute.update', target: { ...target, featureId }, set })!.layer;
  const first = update(layer, 0, { n: 4 });
  const privateRows = first.data.getRecords();
  const firstWrite = privateRows[0];
  expect(privateRows).not.toBe(data.getRecords());
  expect(firstWrite).not.toBe(sharedRow);
  expect(privateRows[1]).toBe(sharedRow);
  const second = update(first, 1, { n: 6 });
  const last = update(second, 0, { n: 8, ['__proto__']: 'literal' });
  expect(last.data.getRecords()).toBe(privateRows);
  expect(last.data.getRecordAt(0)).toBe(firstWrite);
  expect(last.data.getRecordAt(2)).toBe(data.getRecordAt(2));
  expect(last.data.getRecords()).toEqual([{ n: 8, ['__proto__']: 'literal' }, { n: 6 }, { n: 3 }]);
  expect(Object.getPrototypeOf(firstWrite)).toBe(Object.prototype);
  expect(data.getRecords()).toEqual([{ n: 1 }, { n: 1 }, { n: 3 }]);
});

it('keeps zero, null and missing distinct with both key kinds and a field whose name is inherited', () => {
  const draft = new AttributeEdits();
  const target = { sourceId: 'a', dataLayerId: 'layer' };
  const layer: DataLayer = {
    sourceId: 'a',
    id: 'layer',
    name: 'numbers',
    geometry_type: 'table',
    layout: 'XY',
    shapes: null,
    featureIds: [1, '1'],
    data: createDataTable([{ n: 1 }, { n: 2 }]),
    fields: [{ name: 'n', type: 'int32', nullable: true }],
  };
  const first = draft.apply(layer, {
    type: 'attribute.column',
    target,
    ids: ['1', 1],
    field: 'n',
    values: [0, 9],
    nulls: Uint8Array.of(2),
  })!;
  expect(first.layer.data.getRecords()).toEqual([{ n: null }, { n: 0 }]);
  const next = draft.apply(first.layer, {
    type: 'attribute.update',
    target: { ...target, featureId: 1 },
    set: {},
    unset: ['n'],
  })!;
  expect(next.layer.data.getRecords()).toEqual([{}, { n: 0 }]);
  const rename = draft.apply(next.layer, {
    type: 'field.rename',
    target,
    fields: { n: '__proto__' },
  })!;
  expect(Object.hasOwn(rename.layer.data.getRecordAt(1), '__proto__')).toBe(true);
  expect(layer.data?.getRecords()).toEqual([{ n: 1 }, { n: 2 }]);
  expect(() =>
    draft.apply(layer, {
      type: 'attribute.update',
      target: { ...target, featureId: 1 },
      set: { n: 0 },
      unset: ['n'],
    }),
  ).toThrow();
});
