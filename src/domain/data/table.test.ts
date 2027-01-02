import { expect, it, vi } from 'vitest';
import { createDataTable, createTableProvider, inferFields } from './table';

it('reports every sparse column in first occurrence order, including fields added after row zero', () => {
  const rows: Record<string, unknown>[] = [
    { id: 1 },
    { id: 2, station: 'North', elevation: 125 },
    { station: 'South', note: null },
  ];
  const table = createDataTable(rows);
  expect(table.getFields()).toEqual(inferFields(rows).map((field) => field.name));
  expect(table.getFields()).toEqual(['id', 'station', 'elevation', 'note']);
  rows[2].status = 'validated';
  expect(table.getFields().at(-1)).toBe('status');
  expect(createDataTable([]).getFields()).toEqual([]);
});

it('coalesces first use, clears rejected imports and isolates cancellation between readers', async () => {
  const pending = Promise.withResolvers<typeof createDataTable>();
  const load = vi
    .fn()
    .mockRejectedValueOnce(new Error('load error'))
    .mockReturnValueOnce(pending.promise);
  const provider = createTableProvider(load);
  await expect(Promise.all([provider.load(), provider.load()])).rejects.toThrow('load error');
  expect(load).toHaveBeenCalledTimes(1);
  const abort = new AbortController();
  const cancelled = provider.load(abort.signal);
  const waiting = provider.load();
  abort.abort();
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  pending.resolve(createDataTable);
  await waiting;
  await provider.load();
  expect(load).toHaveBeenCalledTimes(2);
});
