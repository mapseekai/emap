import { it, expect, onTestFinished, vi } from 'vitest';
import { createWorkspace } from '../../../src';
import { analysisPreset } from '../../../src/runtime/plugins/analysis';
import { historyPlugin } from '../../../src/runtime/plugins/editing/mutation';

async function setup(rows: Record<string, unknown>[]) {
  const w = await createWorkspace({ preset: analysisPreset, plugins: [historyPlugin] });
  onTestFinished(() => w.dispose());
  await w.addSource('rows', {
    type: 'vector',
    data: {
      type: 'FeatureCollection',
      features: rows.map((properties, id) => ({
        type: 'Feature',
        id,
        properties,
        geometry: { type: 'Point', coordinates: [id, id] },
      })),
    },
  });
  await w.history.clear();
  const layer = { sourceId: 'rows', dataLayerId: w.getSource('rows')!.getLayers()[0].id };
  const read = () => rows.map((_, featureId) => w.getProperties({ ...layer, featureId }));
  const rename = (fields: Record<string, string>) =>
    w.operations.run('fields.rename', { layer, fields });
  return { w, layer, read, rename };
}

it.each([
  [
    { a: 'b', b: 'c' },
    { b: 1, c: 2 },
  ],
  [
    { a: 'b', b: 'a' },
    { b: 1, a: 2 },
  ],
  [
    { a: '"a"', b: 'group,code' },
    { '"a"': 1, 'group,code': 2 },
  ],
  [
    { a: 'name=1', b: 'a.b' },
    { 'name=1': 1, 'a.b': 2 },
  ],
])('renames literal field maps simultaneously with one undo %#', async (fields, expected) => {
  const rows = [{ a: 1, b: 2 }];
  const { w, rename, read } = await setup(rows);
  const commit = vi.fn();
  w.on('commit', commit);
  await rename(fields);
  expect(read()).toEqual([expected]);
  expect(commit).toHaveBeenCalledOnce();
  expect(await w.history.undoAsync()).toBe(true);
  expect(read()).toEqual(rows);
  expect(w.history.canUndo()).toBe(false);
  expect(await w.history.redoAsync()).toBe(true);
  expect(read()).toEqual([expected]);
});

it('replays edits before and after simultaneous rename across a nullable field discovered in a later row', async () => {
  const rows = [{ a: 1 }, { a: 2, b: 3 }];
  const { w, layer, read, rename } = await setup(rows);
  const feature = { ...layer, featureId: 1 };
  await w.attributes.update(feature, { b: 8 });
  await expect(rename({ a: 'b' })).rejects.toThrow();
  await rename({ a: 'b', b: 'z' });
  expect(read()).toStrictEqual([{ b: 1 }, { b: 2, z: 8 }]);
  await w.attributes.update(feature, { z: 5 });
  for (const expected of [[{ b: 1 }, { b: 2, z: 8 }], [{ a: 1 }, { a: 2, b: 8 }], rows]) {
    expect(await w.history.undoAsync()).toBe(true);
    expect(read()).toStrictEqual(expected);
  }
  for (let i = 0; i < 3; i++) expect(await w.history.redoAsync()).toBe(true);
  expect(read()).toStrictEqual([{ b: 1 }, { b: 2, z: 5 }]);
});

it.each([
  null,
  undefined,
  7,
  [],
  { a: null },
  { a: 42 },
  { '': 'x' },
  { a: ' ' },
  { a: 'b' },
  { a: 'c', b: 'c' },
  { missing: 'x' },
])('rejects invalid mappings without consuming redo %#', async (fields) => {
  const rows = [{ a: 1, b: 2 }];
  const { w, layer, rename, read } = await setup(rows);
  await rename({ a: 'next' });
  await w.history.undoAsync();
  const snapshot = w.features.describe(layer);
  await expect(w.operations.runDynamic('fields.rename', { layer, fields })).rejects.toThrow();
  expect(w.features.describe(layer)).toEqual(snapshot);
  expect(read()).toStrictEqual(rows);
  expect(w.history.canUndo()).toBe(false);
  expect(w.history.canRedo()).toBe(true);
  await w.history.redoAsync();
  expect(read()).toEqual([{ next: 1, b: 2 }]);
});
