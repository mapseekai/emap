import { it, onTestFinished, expect, vi } from 'vitest';
import { createWorkspace, editorPreset } from '../../../src';
import type { Change } from '../../../src/domain/edit/changes';

async function setup() {
  const w = await createWorkspace({ preset: editorPreset });
  onTestFinished(() => w.dispose());
  const keys = [42, '42', 19, 'sparse', 100] as const;
  const rows = [
    { label: 'west', score: 10 },
    { label: null, score: 0 },
    { score: null },
    {},
    { label: 'east', score: 4 },
  ];
  await w.addSources(
    ['a', 'b'].map((id, index) => ({
      id,
      type: 'vector' as const,
      data: {
        type: 'FeatureCollection',
        features: keys.map((key, i) => ({
          type: 'Feature',
          id: key,
          properties: rows[i],
          geometry: { type: 'Point', coordinates: [i, index] },
        })),
      },
    })),
  );
  await w.history.clear();
  const layer = (sourceId: string) => ({
    sourceId,
    dataLayerId: w.getSource(sourceId)!.getLayers()[0].id,
  });
  const ref = (row: number, id = 'a') => ({ ...layer(id), featureId: keys[row] });
  const page = (id = 'a') =>
    w.features
      .page(layer(id), { geometry: true })
      .items.map((row) => [row.feature.featureId, row.properties, row.geometry]);
  const stable = page('b');
  const original = page();
  const commit = vi.fn();
  w.on('commit', commit);
  const apply = (changes: Change[]) =>
    w.mutation.apply({ base: [w.mutation.snapshot(layer('a'))], changes });
  return { w, ref, layer, page, stable, original, apply, commit };
}

it('applies overlapping selection transforms in order with one undo and no partial publication', async () => {
  const { w, ref, layer, page, original, commit, apply } = await setup();
  const target = layer('a');
  const changes: Change[] = [
    { type: 'feature.translate', target, ids: ['sparse', 42], delta: [1, 2] },
    { type: 'feature.translate', target, ids: ['sparse', '42'], delta: [2, 1] },
    { type: 'feature.scale', target, ids: ['sparse'], anchor: [0, 0], factor: 2 },
  ];
  await apply(changes);
  expect(commit).toHaveBeenCalledOnce();
  expect(w.features.bounds(ref(3))).toEqual([12, 6, 12, 6]);
  expect(w.features.bounds(ref(0))).toEqual([1, 2, 1, 2]);
  expect(w.features.bounds(ref(1))).toEqual([3, 1, 3, 1]);
  const after = page();
  await w.history.undoAsync();
  expect(page()).toStrictEqual(original);
  await w.mutation.transaction(async (tx) => {
    for (const change of changes) await tx.stage(change);
  });
  expect(page()).toStrictEqual(after);
  await w.history.undoAsync();
  await expect(
    apply([...changes, { type: 'feature.translate', target, ids: [42, 42], delta: [1, 1] }]),
  ).rejects.toThrow();
  expect(page()).toStrictEqual(original);
  expect(w.history.canUndo()).toBe(false);
});

it.each([
  [1, 3],
  [2, 4],
  [4, 0],
  [3, 2, 1],
])(
  'deletes nonconsecutive keys on two layers atomically, preserving all surviving geometry and sparse rows %#',
  async (...deleted) => {
    const { w, ref, layer, page, stable, original, commit } = await setup();
    await w.mutation.transaction(async (tx) => {
      for (const key of deleted)
        for (const id of ['a', 'b'])
          await tx.stage({ type: 'feature.delete', target: ref(key, id) });
      expect(page()).toStrictEqual(original);
      expect(page('b')).toStrictEqual(stable);
    });
    expect(commit).toHaveBeenCalledOnce();
    const remaining = original.filter((_, i) => !deleted.includes(i));
    const other = stable.filter((_, i) => !deleted.includes(i));
    expect(page()).toStrictEqual(remaining);
    expect(page('b')).toStrictEqual(other);
    expect(w.features.describe(layer('a')).count).toBe(remaining.length);
    await w.history.undoAsync();
    expect(page()).toStrictEqual(original);
    expect(page('b')).toStrictEqual(stable);
    await w.history.redoAsync();
    expect(page()).toStrictEqual(remaining);
    expect(page('b')).toStrictEqual(other);
  },
);

it.each([
  'feature.reorder',
  'attribute.column',
  'field.rename',
  'field.remove',
  'feature.delete',
  'feature.replace',
  'feature.translate',
  'feature.insert',
] as const)(
  'reverts %s with no drift in a second layer and preserves old read results',
  async (type) => {
    const { w, ref, layer, page, stable, original, apply } = await setup();
    const target = layer('a');
    const point = { type: 'Point', coordinates: [8, 9] };
    function edit(): Change {
      switch (type) {
        case 'feature.reorder':
          return { type, target, ids: ['sparse', 100, 19, '42', 42] };
        case 'attribute.column':
          return {
            type,
            target,
            field: 'score',
            ids: ['42', 42, 100],
            values: [8, 9, 0],
            nulls: Uint8Array.of(2),
          };
        case 'field.rename':
          return { type, target, fields: { label: 'road' } };
        case 'field.remove':
          return { type, target, name: 'score' };
        case 'feature.delete':
          return { type, target: ref(1) };
        case 'feature.replace':
          return { type, target: ref(1), geometry: point };
        case 'feature.translate':
          return { type, target, ids: ['42', 19], delta: [7, 9] };
        case 'feature.insert':
          return { type, target, geometry: point, properties: { label: 'extra', score: 1 } };
      }
    }
    await apply([edit()]);
    const after = page();
    expect(after).not.toEqual(original);
    expect(page('b')).toStrictEqual(stable);
    if (type === 'attribute.column')
      expect(after.map((row) => row[1])).toEqual([
        { label: 'west', score: null },
        { label: null, score: 8 },
        { score: null },
        {},
        { label: 'east', score: 0 },
      ]);
    if (type === 'feature.reorder')
      expect(after).toEqual([original[3], original[4], original[2], original[1], original[0]]);
    if (type === 'feature.translate') {
      expect(w.features.bounds(ref(1))).toEqual([8, 9, 8, 9]);
      expect(w.features.bounds(ref(0))).toEqual([0, 0, 0, 0]);
    }
    expect(await w.history.undoAsync()).toBe(true);
    expect(page()).toStrictEqual(original);
    expect(w.history.canUndo()).toBe(false);
    expect(await w.history.redoAsync()).toBe(true);
    expect(page()).toStrictEqual(after);
    expect(page('b')).toStrictEqual(stable);
  },
);

it.each([
  'unknown key',
  'duplicate key',
  'misaligned',
  'type',
  'column mask',
  'unknown record',
  'duplicate target',
  'schema',
  'missing field',
])(
  'declines a malformed %s without publishing the preceding write or consuming redo',
  async (reason) => {
    const { w, page, original, layer, ref, apply, commit } = await setup();
    await w.attributes.update(ref(0), { label: 'valid' });
    await w.history.undoAsync();
    commit.mockClear();
    const target = layer('a');
    const column = {
      type: 'attribute.column' as const,
      target,
      field: 'score',
      ids: [42, 19],
      values: [1, 2],
    };
    const invalid: Record<string, Change> = {
      'unknown key': { ...column, ids: [42, 88] },
      'duplicate key': { ...column, ids: [42, 42] },
      misaligned: { ...column, values: [7] },
      type: { ...column, values: [7, 'not numeric'] },
      'column mask': { ...column, nulls: Uint8Array.of(1, 2) },
      'unknown record': { type: 'feature.delete', target: { ...target, featureId: 'absent' } },
      'duplicate target': { type: 'feature.reorder', target, ids: [42, 42, 19, 'sparse', 100] },
      schema: { type: 'field.rename', target, fields: { label: 'score' } },
      'missing field': { type: 'field.remove', target, name: 'toString' },
    };
    const state = w.features.describe(target);
    await expect(
      apply([
        { type: 'attribute.update', target: ref(0), set: { label: 'staged' } },
        invalid[reason],
      ]),
    ).rejects.toThrow();
    expect(page()).toStrictEqual(original);
    expect(w.features.describe(target)).toEqual(state);
    expect(commit).not.toHaveBeenCalled();
    expect(w.history.canRedo()).toBe(true);
    expect(await w.history.redoAsync()).toBe(true);
    expect(w.getProperties(ref(0)).label).toBe('valid');
  },
);
