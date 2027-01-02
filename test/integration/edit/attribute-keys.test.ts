import { it, expect, onTestFinished } from 'vitest';
import { createWorkspace, editorPreset } from '../../../src';
import type { Change } from '../../../src/domain/edit/changes';

const fields = [
  'name',
  'constructor',
  'toString',
  'hasOwnProperty',
  '__proto__',
  '1',
  'a,b',
  '"quoted"',
];

it('publishes nothing when all field renames are identities', async () => {
  const { w, layer } = await targetFor('station');
  const before = w.features.snapshot(layer);
  const outcome = await w.mutation.apply({
    base: [before],
    changes: [{ type: 'field.rename', target: layer, fields: { station: 'station' } }],
  });
  expect(outcome).toEqual({ changed: false });
  expect(w.features.snapshot(layer)).toEqual(before);
  expect(w.history.canUndo()).toBe(false);
});

it('detaches shared binary data from the original source, updates, defaults, history and reads', async () => {
  const w = await createWorkspace({ preset: editorPreset });
  onTestFinished(() => w.dispose());
  const buffer = new SharedArrayBuffer(32);
  const binary = new Uint8Array(buffer, 8, 3);
  binary.set([2, 4, 6]);
  const adding = w.addSource('bins', {
    type: 'vector',
    data: { type: 'Feature', id: 'row', geometry: null, properties: { payload: { raw: binary } } },
  });
  binary[0] = 3;
  await adding;
  const target = { sourceId: 'bins', dataLayerId: w.getSource('bins')!.getLayers()[0].id };
  const ref = { ...target, featureId: 'row' };
  const read = () => w.getProperties(ref);
  expect(read().payload).toEqual({ raw: Uint8Array.of(2, 4, 6) });
  const pending = w.mutation.apply({
    base: [w.features.snapshot(target)],
    changes: [
      { type: 'field.add', target, field: { name: 'bytes', type: 'binary', defaultValue: binary } },
      { type: 'field.add', target, field: { name: 'extra', type: 'binary' } },
      { type: 'attribute.column', target, field: 'extra', ids: ['row'], values: [binary] },
      { type: 'attribute.update', target: ref, set: { payload: { raw: [binary] } } },
    ],
  });
  binary[0] = 5;
  await pending;
  const expected = Uint8Array.of(3, 4, 6);
  const bytes = read().bytes;
  expect(bytes).toEqual(expected);
  if (!(bytes instanceof Uint8Array)) throw new Error('Expected binary bytes');
  bytes[0] = 9;
  binary.fill(0);
  expect(read()).toEqual({ bytes: expected, extra: expected, payload: { raw: [expected] } });
  expect(w.attributes.fields(target).find((f) => f.name === 'bytes')?.defaultValue).toEqual(
    expected,
  );
  await w.history.undoAsync();
  expect(read()).toEqual({ payload: { raw: Uint8Array.of(2, 4, 6) } });
  await w.history.redoAsync();
  expect(read()).toEqual({ bytes: expected, extra: expected, payload: { raw: [expected] } });
});
async function targetFor(name: string) {
  const w = await createWorkspace({ preset: editorPreset });
  onTestFinished(() => w.dispose());
  await w.addSource('rows', {
    type: 'vector',
    data: {
      type: 'FeatureCollection',
      features: [0, 1].map((id) => ({
        type: 'Feature',
        id,
        properties: id === 1 ? { [name]: 'original' } : {},
        geometry: { type: 'Point', coordinates: [id, 0] },
      })),
    },
  });
  await w.history.clear();
  const layer = { sourceId: 'rows', dataLayerId: w.getSource('rows')!.getLayers()[0].id };
  const ref = (featureId: number) => ({ ...layer, featureId });
  return { w, layer, ref };
}
it.each(fields)(
  'distinguishes own data from inherited or absent %s on update and undo',
  async (key) => {
    const { w, ref } = await targetFor(key);
    const row = () => w.getProperties(ref(0));
    expect(Object.hasOwn(row(), key)).toBe(false);
    await w.attributes.update(ref(0), { [key]: 'new' });
    expect(Object.hasOwn(row(), key)).toBe(true);
    expect(row()[key]).toBe('new');
    expect(w.getProperties(ref(1))[key]).toBe('original');
    await w.history.undoAsync();
    expect(Object.hasOwn(row(), key)).toBe(false);
    expect(w.getProperties(ref(1))[key]).toBe('original');
    await w.history.redoAsync();
    expect(row()[key]).toBe('new');
    await w.attributes.update(ref(0), {}, [key]);
    expect(Object.hasOwn(row(), key)).toBe(false);
    await w.history.undoAsync();
    expect(row()[key]).toBe('new');
  },
);

it.each(fields)('fills the declared default for the literal key %s on new records', async (key) => {
  const { w, layer: target } = await targetFor('existing');
  const result = await w.mutation.apply({
    base: [w.features.snapshot(target)],
    changes: [
      { type: 'field.add', target, field: { name: key, type: 'string', defaultValue: 'default' } },
      { type: 'feature.insert', target, geometry: { type: 'Point', coordinates: [0, 1] } },
    ],
  });
  expect(result.changed).toBe(true);
  const current = () => w.features.page(target).items.map((item) => item.properties);
  expect(current()[2]).toEqual({ [key]: 'default' });
  await w.history.undoAsync();
  expect(current()).toHaveLength(2);
  await w.history.redoAsync();
  expect(current()[2]).toEqual({ [key]: 'default' });
});

it.each(fields)('replays add, rename and remove of a literal field named %s', async (key) => {
  const { w, layer: target, ref } = await targetFor('existing');
  const names = () => w.features.describe(target).fields.map((field) => field.name);
  const rows = () => [0, 1].map((id) => w.getProperties(ref(id)));
  const apply = (change: Change) =>
    w.mutation.apply({ base: [w.features.snapshot(target)], changes: [change] });
  await apply({
    type: 'field.add',
    target,
    field: { name: key, type: 'string', defaultValue: 'base' },
  });
  expect(rows()).toEqual([{ [key]: 'base' }, { [key]: 'base', existing: 'original' }]);
  expect(names()).toEqual(['existing', key]);
  await apply({ type: 'field.rename', target, fields: { [key]: 'next' } });
  expect(names()).toEqual(['existing', 'next']);
  expect(rows()).toEqual([{ next: 'base' }, { existing: 'original', next: 'base' }]);
  await apply({ type: 'field.remove', target, name: 'next' });
  expect(rows()).toEqual([{}, { existing: 'original' }]);
  for (const expected of [['existing', 'next'], ['existing', key], ['existing']]) {
    expect(await w.history.undoAsync()).toBe(true);
    expect(names()).toEqual(expected);
  }
  expect(rows()).toEqual([{}, { existing: 'original' }]);
  for (const expected of [['existing', key], ['existing', 'next'], ['existing']]) {
    expect(await w.history.redoAsync()).toBe(true);
    expect(names()).toEqual(expected);
  }
});
