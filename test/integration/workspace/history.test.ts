import { describe, it, expect, vi } from 'vitest';
import { createWorkspace, type Authorize } from '../../../src';
import { mutationPlugin } from '../../../src/runtime/presets/editor';
import { WorkspaceHistory, type HistoryOptions } from '../../../src/engine/editing/history';
import type { CatalogCommit } from '../../../src/engine/workspace/catalog';

async function setup(options: HistoryOptions = {}, authorize?: Authorize) {
  const workspace = await createWorkspace({ plugins: [mutationPlugin], authorize });
  const features = Array.from({ length: 1000 }, (_, id) => ({
    type: 'Feature',
    id,
    properties: { label: 'old' },
    geometry: { type: 'Point', coordinates: [id / 20, 20] },
  }));
  await workspace.addSource('points', {
    type: 'vector',
    data: { type: 'FeatureCollection', features },
  });
  const { access, catalog } = workspace.ctx.workspaceData;
  const caller = access.attach({ editing: true, readOnly: false });
  await caller.refresh(['points']);
  const log = new WorkspaceHistory(catalog, options);
  const history = log.bind(caller);
  const target = {
    sourceId: 'points',
    dataLayerId: workspace.getSource('points')!.getLayers()[0].id,
    featureId: 62,
  };
  return {
    catalog,
    history,
    log,
    target,
    label: () => workspace.getProperties(target).label,
    update: (label: string) => workspace.attributes.update(target, { label }),
    async close() {
      log.dispose();
      caller.close();
      await workspace.dispose();
    },
  };
}
describe('workspace history with a bounded inverse', () => {
  it('charges exclusive columns only, evicts the oldest step and releases pins at the branch boundary', async () => {
    const { catalog, history, log, label, update, close } = await setup({ maxBytes: 17000 });
    try {
      await update('first');
      expect(log.stats().retainedBytes).toBeGreaterThanOrEqual(8000);
      expect(log.stats().retainedBytes).toBeLessThan(8500);
      await update('second');
      await update('third');
      expect(log.stats().undo).toBe(2);
      expect(() => catalog.assertUnused('points')).toThrow();
      await history.undoAsync();
      await history.undoAsync();
      expect(label()).toBe('first');
      expect(await history.undoAsync()).toBe(false);
      await update('branch');
      expect(history.canRedo()).toBe(false);
      await history.clear();
      expect(log.stats()).toEqual({ undo: 0, redo: 0, retainedBytes: 0 });
      catalog.assertUnused('points');
    } finally {
      await close();
    }
  });
  it('rejects a required inverse over budget before publication, without damaging the prior step', async () => {
    const { catalog, history, log, update, label, close } = await setup({ maxBytes: 10000 });
    try {
      const huge = 'X'.repeat(18000);
      await update(huge);
      const base = catalog.state;
      const listener = vi.fn();
      catalog.on('commit', listener);
      await expect(update('tiny')).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
      expect(label()).toBe(huge);
      expect(catalog.state).toBe(base);
      expect(listener).not.toHaveBeenCalled();
      expect(log.stats().undo).toBe(1);
      await expect(history.undoAsync()).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
      expect(log.stats().redo).toBe(0);
      expect(catalog.state).toBe(base);
    } finally {
      await close();
    }
  });
  it('changes the budget to the retained direction and exposes the real stack at notification time', async () => {
    const { catalog, history, log, update, target, close } = await setup();
    try {
      await update('x'.repeat(30000));
      const small = log.stats().retainedBytes;
      const events: unknown[] = [];
      catalog.on<CatalogCommit>('commit', ({ receipt }) =>
        events.push([
          receipt.origin,
          history.canUndo(),
          history.canRedo(),
          receipt.impact.features,
        ]),
      );
      await history.undoAsync();
      expect(log.stats().retainedBytes).toBeGreaterThan(small + 29000);
      await history.redoAsync();
      expect(log.stats().retainedBytes).toBe(small);
      expect(events).toEqual([
        ['undo', false, true, [target]],
        ['redo', true, false, [target]],
      ]);
    } finally {
      await close();
    }
  });
  it('clears local candidates on a remote publication even with captureHistory disabled', async () => {
    const { catalog, log, update, close } = await setup();
    try {
      await update('first');
      const base = catalog.state;
      const { dataset } = base.layers.resolve('points');
      catalog.publish({
        base,
        origin: 'remote',
        sourceIds: ['points'],
        captureHistory: false,
        datasets: new Map([
          [dataset.id, { dataset: { ...dataset, name: 'remote' }, changed: ['metadata'] }],
        ]),
      });
      expect(log.stats()).toEqual({ undo: 0, redo: 0, retainedBytes: 0 });
      catalog.assertUnused('points');
    } finally {
      await close();
    }
  });
  it('does not jump to a new stack head while authorization is pending', async () => {
    const pending = Promise.withResolvers<boolean>();
    const entered = Promise.withResolvers<void>();
    const { history, update, label, close } = await setup({}, ({ operation }) => {
      if (operation !== 'history.undo') return true;
      entered.resolve();
      return pending.promise;
    });
    try {
      await update('first');
      const undo = history.undoAsync();
      await entered.promise;
      await update('second');
      pending.resolve(true);
      await expect(undo).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
      expect(label()).toBe('second');
      expect(await history.undoAsync()).toBe(true);
      expect(label()).toBe('first');
    } finally {
      await close();
    }
  });
});
