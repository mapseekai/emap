import { it, expect, onTestFinished } from 'vitest';
import { createWorkspace, editorPreset } from '../../../src';

import { readVector, type FieldSchema } from '../../../src/runtime/plugins/data/io';

async function empty(fields: FieldSchema[]) {
  const w = await createWorkspace({ preset: editorPreset });
  onTestFinished(() => w.dispose());
  const native = await readVector({ type: 'Point', coordinates: [0, 1] }, { id: 'seed' });
  const layer = native.layers[0];
  if (layer.geometry_type !== 'point') throw new Error('Expected a point layer');
  layer.featureIds = [];
  layer.shapes = {
    featureOffsets: Uint32Array.of(0),
    xx: new Float64Array(),
    yy: new Float64Array(),
  };
  delete layer.data;
  layer.fields = fields;
  await w.addSource('empty', { type: 'vector', format: 'native', data: native });
  await w.history.clear();
  const target = { sourceId: 'empty', dataLayerId: w.getSource('empty')!.getLayers()[0].id };
  return { w, target };
}
const label = {
  name: 'label',
  type: 'string' as const,
  defaultValue: 'new',
  length: 10,
  metadata: { units: 'text' },
};
it('preserves ordered, typed schema defaults without rows through compound field edits and history', async () => {
  const { w, target } = await empty([label]);
  const schema = () => w.features.describe(target).fields;
  const active = { name: 'active', type: 'boolean' as const, defaultValue: false };
  const title = { ...label, name: 'title' };
  for (const [change, expected] of [
    [{ type: 'field.add', target, field: active }, [label, active]],
    [{ type: 'field.rename', target, fields: { label: 'title' } }, [title, active]],
    [{ type: 'field.remove', target, name: 'active' }, [title]],
  ] as const) {
    await w.mutation.apply({ base: [w.features.snapshot(target)], changes: [change] });
    expect(schema()).toEqual(expected);
    expect(w.features.describe(target).count).toBe(0);
  }
  for (const expected of [[title, active], [label, active], [label]]) {
    expect(await w.history.undoAsync()).toBe(true);
    expect(schema()).toEqual(expected);
  }
  for (const expected of [[label, active], [title, active], [title]]) {
    expect(await w.history.redoAsync()).toBe(true);
    expect(schema()).toEqual(expected);
  }
});
it.each([
  [label, label],
  [{ ...label, name: '' }],
  [{ ...label, defaultValue: 9 }],
  [{ ...label, length: 1 }],
  [{ name: 'size', type: 'int16' as const, defaultValue: 32768 }],
])('rejects invalid and duplicate declarations before source creation %#', async (...fields) => {
  await expect(empty(fields)).rejects.toThrow();
});
