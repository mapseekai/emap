import { describe, expect, it } from 'vitest';
import { copyTableFieldOrder } from '../../source/layer-fields';
import { FieldRenameCommand } from './field-rename';

function makeLayer(records: Record<string, unknown>[]) {
  return { shapes: [], data: { getRecords: () => records } } as any;
}

describe('FieldRenameCommand', () => {
  it('moves the value to the new key on every record', () => {
    const records = [{ a: 1 }, { a: 2 }];
    const layer = makeLayer(records);
    const dataset = { layers: [] };
    new FieldRenameCommand({ layer, from: 'a', to: 'b', dataset }).do();
    expect(records).toEqual([{ b: 1 }, { b: 2 }]);
  });

  it('leaves records without the from-key untouched', () => {
    const records = [{ a: 1 }, { name: 'no-a' }];
    const layer = makeLayer(records);
    const dataset = { layers: [] };
    new FieldRenameCommand({ layer, from: 'a', to: 'b', dataset }).do();
    expect(records[1]).toEqual({ name: 'no-a' });
  });

  it('undo reverses on every record', () => {
    const records = [{ a: 1, name: 'x' }, { a: 2 }];
    const original = JSON.parse(JSON.stringify(records));
    const layer = makeLayer(records);
    const dataset = { layers: [] };
    const cmd = new FieldRenameCommand({ layer, from: 'a', to: 'b', dataset });
    cmd.do();
    cmd.undo();
    expect(records).toEqual(original);
  });

  it('keeps an existing destination in order when the source and destination occupy different rows', () => {
    const records = [{ a: 1 }, { b: 2 }];
    const data = { getRecords: () => records, getFields: () => ['a'] };
    const layer = { shapes: [], data };
    const order = ['a', 'virtual', 'b'];
    copyTableFieldOrder({ getFields: () => order }, data);
    const command = new FieldRenameCommand({ layer, from: 'a', to: 'b', dataset: { layers: [] } });

    command.do();
    expect(data.getFields()).toEqual(['virtual', 'b']);
    expect(records).toEqual([{ b: 1 }, { b: 2 }]);
    command.undo();
    expect(data.getFields()).toEqual(order);
    expect(records).toEqual([{ a: 1 }, { b: 2 }]);
  });
});
