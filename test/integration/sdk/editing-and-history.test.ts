// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { removePlugin } from '../../../src';
import { editorPreset, editingPlugin } from '../../../src/runtime/presets/editor';
import { layer, locations, mount, nextFrame, hits } from './display-host';

async function sample() {
  const map = await mount({}, true);
  const sample = await locations(map);
  map.addLayer(layer()).jumpTo({ center: [0, 0], scale: 10 });
  await map.history.clear();
  const publish = vi.fn();
  map.on('commit', publish);
  const selected = vi.fn();
  map.on('selection', selected);
  const values = () => map.features.page(sample.target).items.map((row) => row.properties?.name);
  const ids = () => map.features.ids(sample.target).items;
  return { map, ...sample, publish, selected, values, ids };
}

it('resolves stable selection identities, copies them on input, and emits only membership changes', async () => {
  const { map, ref, selected } = await sample();
  expect(map.selection.getAll()).toEqual([]);
  map.selection.clear();
  expect(selected).not.toHaveBeenCalled();
  const left = ref('a'),
    right = ref('b');
  const change = [left, left, right];
  map.selection.set(change);
  change.pop();
  left.sourceId = 'none';
  expect(map.selection.getAll()).toEqual([ref('a'), ref('b')]);
  expect(map.selection.has(ref('a'))).toBe(true);
  expect(map.selection.has(ref('c'))).toBe(false);
  map.selection.set([ref('a'), ref('b')]);
  expect(selected).toHaveBeenCalledOnce();
  map.selection.set([right, ref('c')]);
  expect(selected).toHaveBeenLastCalledWith([ref('b'), ref('c')]);
  map.selection.clear();
  map.selection.clear();
  expect(selected).toHaveBeenCalledTimes(3);
  expect(map.history.canUndo()).toBe(false);
});

it.each(['source', 'source-layer', 'stable-id'] as const)(
  'rejects an unresolved %s in a selection without partially replacing previous references',
  async (gap) => {
    const { map, ref, selected } = await sample();
    map.selection.set([ref('a')]);
    const invalid = {
      ...ref('b'),
      ...{
        source: { sourceId: 'missing' },
        'source-layer': { dataLayerId: 'bad' },
        'stable-id': { featureId: 'missing' },
      }[gap],
    };
    expect(() => map.selection.set([ref('c'), invalid])).toThrow();
    expect(map.selection.getAll()).toEqual([ref('a')]);
    expect(selected).toHaveBeenCalledOnce();
  },
);

it('deletes only the selected stable IDs after reordering, clears their local selection and restores rows on undo', async () => {
  const { map, target, ref, publish, ids } = await sample();
  map.selection.set([ref('a'), ref('c')]);
  await map.mutation.apply({
    base: [map.mutation.snapshot(target)],
    changes: [{ type: 'feature.reorder', target, ids: ['b', 'c', 'a'] }],
  });
  expect(ids()).toEqual(['b', 'c', 'a']);
  const before = map.features.snapshot(target);
  expect((await map.editing.deleteSelected()).changed).toBe(true);
  expect(ids()).toEqual(['b']);
  expect(map.getProperties(ref('b'))).toEqual({ name: 'right', population: 15 });
  expect(map.selection.getAll()).toEqual([]);
  expect(publish).toHaveBeenCalledTimes(2);
  expect(await map.undoAsync()).toBe(true);
  expect(ids()).toEqual(['b', 'c', 'a']);
  expect(map.features.snapshot(target).revision).toBeGreaterThan(before.revision);
  expect(map.selection.getAll()).toEqual([]);
  expect(map.canRedo()).toBe(true);
  expect(await map.redoAsync()).toBe(true);
  expect(ids()).toEqual(['b']);
  expect(await map.redoAsync()).toBe(false);
});

it('keeps a staged row edit invisible, publishes only the final property set and restores prior fields on undo', async () => {
  const { map, target, ref, publish, values } = await sample();
  const before = map.features.snapshot(target);
  const plan = map.mutation.begin();
  await plan.stage({
    type: 'attribute.update',
    target: ref('a'),
    set: { name: 'changed', population: 0 },
  });
  await plan.stage({
    type: 'attribute.update',
    target: ref('b'),
    set: { name: 'new', population: 1 },
  });
  expect(plan.getProperties(ref('a'))).toEqual({ name: 'changed', population: 0 });
  expect(values()).toEqual(['left', 'right', 'middle']);
  expect(map.getProperties(ref('b'))).toEqual({ name: 'right', population: 15 });
  expect(publish).not.toHaveBeenCalled();
  const result = await plan.commit();
  expect(result.changed).toBe(true);
  expect(map.features.snapshot(target)).not.toEqual(before);
  expect(values()).toEqual(['changed', 'new', 'middle']);
  expect(map.getProperties(ref('b')).population).toBe(1);
  expect(map.getProperties(ref('a')).population).toBe(0);
  expect(publish).toHaveBeenCalledOnce();
  await map.undoAsync();
  expect(values()).toEqual(['left', 'right', 'middle']);
  expect(map.getProperties(ref('b')).population).toBe(15);
  expect(map.canUndo()).toBe(false);
  await map.redoAsync();
  expect(values()).toEqual(['changed', 'new', 'middle']);
});

it.each(['undoAsync', 'redoAsync'] as const)(
  'never publishes a staged edit after %s advances a captured revision',
  async (operation) => {
    const { map, ref, publish } = await sample();
    await map.attributes.update(ref('a'), { name: 'kept' });
    await map.attributes.update(ref('a'), { name: 'redoable' });
    await map.undoAsync();
    const tx = map.mutation.begin();
    await tx.stage({ type: 'attribute.update', target: ref('b'), set: { name: 'draft' } });
    expect(map.getProperties(ref('b')).name).toEqual('right');
    expect(await map[operation]()).toBe(true);
    await expect(tx.commit()).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(publish).toHaveBeenCalledTimes(4);
    expect(map.getProperties(ref('b')).name).toBe('right');
    expect(map.getProperties(ref('a')).name).toBe(operation === 'undoAsync' ? 'left' : 'redoable');
  },
);
it.each(['cancel', 'reject', 'stale'] as const)(
  'discards partial attributes on %s and releases the mutation pin',
  async (mode) => {
    const { map, ref, publish, values, target } = await sample();
    const tx = map.mutation.begin();
    await tx.stage({ type: 'attribute.update', target: ref('a'), set: { name: 'proposed' } });
    if (mode === 'cancel') tx.rollback();
    else if (mode === 'reject') {
      await expect(
        tx.stage({ type: 'attribute.update', target: ref('missing'), set: { name: 'fail' } }),
      ).rejects.toThrow();
      tx.rollback();
    } else {
      await map.attributes.update(ref('c'), { name: 'other client' });
      await expect(tx.commit()).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    }
    expect(values()[0]).toBe('left');
    expect(publish).toHaveBeenCalledTimes(mode === 'stale' ? 1 : 0);
    await expect(tx.commit()).rejects.toThrow();
    expect(map.features.ids(target).items).toEqual(['a', 'b', 'c']);
    await map.attributes.update(ref('a'), { name: 'next' });
    expect(values()[0]).toBe('next');
  },
);

it('records only real changes, respects a cleared baseline, and invalidates redo on the next write', async () => {
  const { map, target, ref, publish } = await sample();
  expect(await map.undoAsync()).toBe(false);
  expect(await map.redoAsync()).toBe(false);
  expect(await map.attributes.update(ref('a'), { name: 'left' })).toEqual({ changed: false });
  expect(publish).not.toHaveBeenCalled();
  await map.attributes.update(ref('a'), { name: 'A1' });
  await map.attributes.update(ref('a'), { name: 'A2' });
  await map.undoAsync();
  const checkpoint = map.features.snapshot(target);
  expect(map.canRedo()).toBe(true);
  await map.attributes.update(ref('a'), { name: 'A3' });
  expect(map.canRedo()).toBe(false);
  expect(map.features.snapshot(target).revision).toBeGreaterThan(checkpoint.revision);
  await map.history.clear();
  expect(map.canUndo()).toBe(false);
  expect(map.canRedo()).toBe(false);
  expect(map.getProperties(ref('a')).name).toBe('A3');
});

it.each(['district', 'amount', '排名', 'amount 2024', 'with.dots'])(
  'publishes a field named %s with default values and reverses the whole schema transaction',
  async (field) => {
    const { map, target, ref, publish } = await sample();
    const original = map.attributes.fields(target);
    await map.mutation.transaction(async (tx) => {
      await tx.stage({
        type: 'field.add',
        target,
        field: { name: field, type: 'int32', defaultValue: 2 },
      });
      await tx.stage({ type: 'attribute.update', target: ref('a'), set: { [field]: 15 } });
      await tx.stage({ type: 'field.rename', target, fields: { [field]: 'final' } });
    });
    expect(map.getProperties(ref('a')).final).toBe(15);
    expect(map.getProperties(ref('b')).final).toBe(2);
    expect(map.getProperties(ref('a'))).not.toHaveProperty(field);
    expect(publish).toHaveBeenCalledOnce();
    await map.undoAsync();
    expect(map.attributes.fields(target)).toEqual(original);
    expect(map.getProperties(ref('a'))).not.toHaveProperty('final');
    await map.redoAsync();
    expect(map.getProperties(ref('c')).final).toBe(2);
    await map.mutation.apply({
      base: [map.features.snapshot(target)],
      changes: [{ type: 'field.remove', target, name: 'final' }],
    });
    expect(map.getProperties(ref('a'))).not.toHaveProperty('final');
    await map.undoAsync();
    expect(map.getProperties(ref('a')).final).toBe(15);
  },
);

it.each([
  [7, -3],
  [-2, 5],
  [1.5, 0.3],
] as const)(
  'translates selected rows by (%d,%d), rebuilding only the changed spatial hits',
  async (dx, dy) => {
    const { map, target, ref, publish } = await sample();
    map.selection.set([ref('a'), ref('c')]);
    await nextFrame(map);
    expect(hits(map, -12, 0)[0]?.ref).toEqual(ref('a'));
    const previous = map.features.snapshot(target);
    const moved = await map.editing.advanced({
      type: 'moveSelected',
      target,
      featureIds: ['a', 'c'],
      delta: [dx, dy],
    });
    expect(moved.changed).toBe(true);
    expect(publish).toHaveBeenCalledOnce();
    expect(map.getSource('cities')?.getBounds()).toEqual([
      -12 + dx,
      Math.min(0, dy),
      12,
      Math.max(0, dy),
    ]);
    expect(map.features.snapshot(target)).not.toEqual(previous);
    expect(map.selection.getAll()).toEqual([ref('a'), ref('c')]);
    await nextFrame(map);
    expect(hits(map, -12 + dx, dy)[0]?.ref).toEqual(ref('a'));
    expect(hits(map, 12, 0)[0]?.ref).toEqual(ref('b'));
    await map.undoAsync();
    await nextFrame(map);
    expect(hits(map, -12, 0)[0]?.ref).toEqual(ref('a'));
    expect(map.getSource('cities')?.getBounds()).toEqual([-12, 0, 12, 0]);
    await map.redoAsync();
    expect(map.getSource('cities')?.getBounds()?.[3]).toBe(Math.max(0, dy));
  },
);

it.each(['unknown-id', 'unknown-layer', 'zero', 'non-finite', 'wrong-owner'] as const)(
  'guards a %s translation against publication of a partial edit',
  async (reason) => {
    const { map, target, ref, publish } = await sample();
    const invalid = {
      ...target,
      ...(reason === 'unknown-layer'
        ? { dataLayerId: 'missing' }
        : reason === 'wrong-owner'
          ? { sourceId: 'another' }
          : {}),
    };
    const edit = map.editing.advanced({
      type: 'moveSelected',
      target: invalid,
      featureIds: reason === 'unknown-id' ? ['a', 'unknown'] : ['a'],
      delta: reason === 'zero' ? [0, 0] : [3, reason === 'non-finite' ? Infinity : 4],
    });
    if (reason === 'zero') expect(await edit).toEqual({ changed: false });
    else await expect(edit).rejects.toThrow();
    expect(map.getProperties(ref('a')).name).toEqual('left');
    expect(map.features.bounds(ref('a'))).toEqual([-12, 0, -12, 0]);
    expect(publish).not.toHaveBeenCalled();
    expect(map.canUndo()).toBe(false);
  },
);

it('drops a provider-owned preview and restores navigation when the editor plugin is unloaded', async () => {
  const map = await mount(
    {
      preset: removePlugin(editorPreset, editingPlugin),
    },
    true,
  );
  const session = map.use(editingPlugin);
  await session.ready;
  const { target, ref } = await locations(map);
  map.addLayer(layer()).jumpTo({ center: [0, 0], scale: 6 });
  await map.history.clear();
  map.editing.setTarget(target);
  await nextFrame(map);
  const point = map.editing.nearestVertex(map.project(-12, 0))!;
  const previous = map.editing;
  await previous.beginVertex(point);
  previous.preview([3, 4]);
  expect(previous.previewing).toBe(true);
  expect(map.features.bounds(ref('a'))).toEqual([-12, 0, -12, 0]);
  await session.dispose();
  expect(map.services.has('editing')).toBe(false);
  expect(() => previous.cancel()).toThrow();
  expect(map.canUndo()).toBe(false);
  const fresh = map.use(editingPlugin);
  await fresh.ready;
  expect(map.editing.previewing).toBe(false);
  expect(map.editing.getTarget()).toBeUndefined();
  expect(map.features.bounds(ref('a'))).toEqual([-12, 0, -12, 0]);
});

it('does not confuse a CRS-bearing screen preview with a committed native claim', async () => {
  const { map, target, ref } = await sample();
  map.editing.setTarget(target);
  await nextFrame(map);
  const before = map.features.snapshot(target);
  const selected = map.editing.nearestVertex(map.project(-12, 0));
  expect(selected?.feature).toEqual(ref('a'));
  await map.editing.beginVertex(selected!);
  map.editing.preview([2, 5]);
  await map.attributes.update(ref('a'), { name: 'different' });
  expect(map.editing.previewing).toBe(false);
  expect(map.features.bounds(ref('a'))).toEqual([-12, 0, -12, 0]);
  await expect(map.editing.beginVertex(selected!)).rejects.toThrow();
  expect(map.features.snapshot(target)).not.toEqual(before);
  expect(map.getProperties(ref('a')).name).toBe('different');
});
