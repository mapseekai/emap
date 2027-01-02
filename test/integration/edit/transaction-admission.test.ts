import { expect, it, vi, onTestFinished } from 'vitest';
import { createWorkspace, editorPreset } from '../../../src';

async function session() {
  const w = await createWorkspace({ preset: editorPreset });
  onTestFinished(() => w.dispose());
  await w.addSource('rows', {
    type: 'vector',
    data: {
      type: 'Feature',
      id: 7,
      properties: { value: 'original' },
      geometry: { type: 'Point', coordinates: [0, 0] },
    },
  });
  await w.history.clear();
  const target = {
    sourceId: 'rows',
    dataLayerId: w.getSource('rows')!.getLayers()[0].id,
    featureId: 7,
  };
  const update = (value: string) => ({ type: 'attribute.update' as const, target, set: { value } });
  const commit = vi.fn();
  w.on('commit', commit);
  return { w, target, update, commit };
}
it('drains admitted changes in order and closes synchronously before accepting more', async () => {
  const { w, target, update, commit } = await session();
  const tx = w.mutation.begin();
  const a = tx.stage(update('first'));
  const b = tx.stage(update('second'));
  expect(w.getProperties(target).value).toBe('original');
  const publication = tx.commit();
  const refused = expect(tx.stage(update('late'))).rejects.toThrow();
  await Promise.all([a, b, refused, publication]);
  expect(w.getProperties(target).value).toBe('second');
  expect(commit).toHaveBeenCalledOnce();
  expect(await w.history.undoAsync()).toBe(true);
  expect(w.getProperties(target).value).toBe('original');
  expect(w.history.canUndo()).toBe(false);
  expect(await w.history.redoAsync()).toBe(true);
  expect(w.getProperties(target).value).toBe('second');
  await expect(tx.commit()).rejects.toThrow();
});

it.each(['commit', 'rollback'] as const)(
  'releases the lock when a staged edit is invalid before %s',
  async (action) => {
    const { w, target, commit, update } = await session();
    const before = w.features.describe(target);
    const tx = w.mutation.begin();
    await tx.stage(update('pending'));
    expect(tx.getProperties(target)).toEqual({ value: 'pending' });
    expect(w.getProperties(target)).toEqual({ value: 'original' });
    await expect(
      tx.stage({ ...update('bad'), target: { ...target, featureId: 99 } }),
    ).rejects.toThrow();
    if (action === 'commit') await expect(tx.commit()).rejects.toThrow();
    else tx.rollback();
    expect(w.features.describe(target)).toEqual(before);
    expect(commit).not.toHaveBeenCalled();
    expect(w.history.canUndo()).toBe(false);
    await w.attributes.update(target, { value: 'next' });
    expect(w.getProperties(target)).toEqual({ value: 'next' });
    expect(commit).toHaveBeenCalledOnce();
  },
);

it('retires in-flight geometry changes when the transaction is rolled back without advancing history', async () => {
  const { w, target, commit } = await session();
  const original = w.features.describe(target);
  const tx = w.mutation.begin();
  const staged = tx.stage({
    type: 'feature.replace',
    target,
    geometry: { type: 'Point', coordinates: [39, 18] },
  });
  tx.rollback();
  await expect(staged).rejects.toThrow();
  expect(w.features.describe(target)).toEqual(original);
  expect(w.features.bounds(target)).toEqual([0, 0, 0, 0]);
  expect(w.history.canUndo()).toBe(false);
  expect(commit).not.toHaveBeenCalled();
});

it.each(['stage', 'commit', 'undo', 'redo'] as const)(
  'keeps observer state and both stacks intact when a %s is not admitted',
  async (phase) => {
    let allow = true;
    const actionLog: string[] = [];
    const w = await createWorkspace({
      preset: editorPreset,
      authorize: (request) => {
        actionLog.push(request.action);
        return request.action !== 'edit' || allow;
      },
    });
    onTestFinished(() => w.dispose());
    const source = (id: string) => ({
      id,
      type: 'vector' as const,
      data: {
        type: 'Feature',
        id: 17,
        properties: { name: id },
        geometry: { type: 'Point', coordinates: [0, id === 'left' ? 1 : 3] },
      },
    });
    await w.addSources([source('left'), source('right')]);
    const target = (sourceId: string) => ({
      sourceId,
      dataLayerId: w.getSource(sourceId)!.getLayers()[0].id,
      featureId: 17,
    });
    const left = target('left'),
      right = target('right');
    const values = () => [w.getProperties(left).name, w.getProperties(right).name];
    const revisions = () => [w.features.describe(left), w.features.describe(right)];
    const published = vi.fn();
    w.on('commit', published);
    await w.history.clear();
    const tx = w.mutation.begin();
    await tx.stage({ type: 'attribute.update', target: left, set: { name: 'LEFT' } });
    if (phase === 'stage') {
      allow = false;
      await expect(
        tx.stage({
          type: 'attribute.update',
          target: { ...right, featureId: 'missing' },
          set: { name: 'RIGHT' },
        }),
      ).rejects.toThrow();
      tx.rollback();
    } else {
      await tx.stage({ type: 'attribute.update', target: right, set: { name: 'RIGHT' } });
      if (phase === 'commit') {
        allow = false;
        await expect(tx.commit()).rejects.toThrow();
      } else {
        await tx.commit();
        if (phase === 'redo') await w.history.undoAsync();
        const before = revisions();
        const names = values();
        const canUndo = w.history.canUndo(),
          canRedo = w.history.canRedo();
        published.mockClear();
        allow = false;
        await expect(
          phase === 'undo' ? w.history.undoAsync() : w.history.redoAsync(),
        ).rejects.toThrow();
        expect(w.history.canUndo()).toBe(canUndo);
        expect(w.history.canRedo()).toBe(canRedo);
        expect(revisions()).toEqual(before);
        expect(values()).toEqual(names);
      }
    }
    expect(published).not.toHaveBeenCalled();
    if (phase !== 'stage') expect(actionLog).toContain('edit');
    allow = true;
    if (phase === 'undo') expect(await w.history.undoAsync()).toBe(true);
    if (phase === 'redo') {
      expect(await w.history.redoAsync()).toBe(true);
      expect(values()).toEqual(['LEFT', 'RIGHT']);
      await w.history.undoAsync();
    }
    expect(values()).toEqual(['left', 'right']);
    expect(w.history.canUndo()).toBe(false);
  },
);
