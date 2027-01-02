import { describe, expect, it, vi } from 'vitest';
import { createWorkspace, editorPreset } from '../../../src';
import { mutationPlugin } from '../../../src/runtime/presets/editor';
import { archivePlugin, snapshotPlugin } from '../../../src/runtime/plugins/persistence';
import type { CancellationSignal } from '../../../src/runtime/contracts';
import type { FeatureRef } from '../../../src/domain/data/references';

const points = {
  type: 'vector' as const,
  data: {
    type: 'Feature',
    id: 7,
    properties: { name: 'old' },
    geometry: { type: 'Point', coordinates: [1, 1] },
  },
};
const asset = { kind: 'asset' as const, format: 'vector', path: 'owned-42' };

describe('revocable mutation handles and durable identity', () => {
  it.each(['authorization', 'resolver'] as const)(
    'ends a rolled back transaction without waiting for a late %s result',
    async (phase) => {
      const entered = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      let requested: CancellationSignal | undefined;
      const w = await createWorkspace({
        preset: editorPreset,
        async authorize({ action }) {
          if (action === 'edit' && phase === 'authorization') {
            entered.resolve();
            await finish.promise;
          }
          return true;
        },
        async datasetResolver({ signal }) {
          requested = signal;
          entered.resolve();
          await finish.promise;
          throw new Error('Late resolver response');
        },
      });
      try {
        await w.addSource('a', points);
        await w.history.clear();
        const target = {
          sourceId: 'a',
          dataLayerId: w.getSource('a')!.getLayers()[0].id,
          featureId: 7,
        };
        const before = w.features.snapshot(target);
        const commits = vi.fn();
        w.on('commit', commits);
        const tx = w.mutation.begin();
        await tx.stage({ type: 'attribute.update', target, set: { name: 'staged' } });
        const pending =
          phase === 'authorization'
            ? tx.commit()
            : tx.stage({ type: 'dataset.replace', target: { datasetId: before.datasetId }, asset });
        const result = pending.then(
          () => 'published',
          (error: unknown) =>
            error instanceof Error && 'code' in error ? error.code : 'unclassified',
        );
        await entered.promise;
        tx.rollback();
        expect(
          await Promise.race([
            result,
            new Promise((resolve) => setImmediate(() => resolve('still waiting'))),
          ]),
        ).toBe('CANCELLED');
        if (phase === 'resolver') expect(requested?.aborted).toBe(true);
        expect(w.getProperties(target)).toEqual({ name: 'old' });
        expect(w.features.snapshot(target)).toEqual(before);
        expect(commits).not.toHaveBeenCalled();
        expect(w.history.canUndo()).toBe(false);
        await w.removeSource('a');
        finish.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(w.getSource('a')).toBeUndefined();
        expect(commits).toHaveBeenCalledOnce();
      } finally {
        finish.resolve();
        await w.dispose();
      }
    },
  );
  it('does not recycle an inserted ID after undo, new branch, or snapshot restore', async () => {
    const w = await createWorkspace({
      preset: editorPreset,
      plugins: [archivePlugin, snapshotPlugin],
    });
    try {
      await w.addSource('a', points);
      const target = { sourceId: 'a', dataLayerId: w.getSource('a')!.getLayers()[0].id };
      const add = {
        type: 'feature.insert' as const,
        target,
        properties: { name: 'new' },
        geometry: { type: 'Point', coordinates: [1, 3] },
      };
      const insert = () =>
        w.mutation.apply({ base: [w.features.snapshot(target)], changes: [add] });
      await insert();
      const first = w.features.ids(target).items.at(-1);
      expect(first).toBe(8);
      await w.history.undoAsync();
      await insert();
      expect(w.features.ids(target).items).toEqual([7, 9]);
      expect(w.history.canRedo()).toBe(false);
      await w.history.undoAsync();
      const snapshot = await w.snapshot.capture();
      const restored = await createWorkspace({
        preset: editorPreset,
        plugins: [archivePlugin, snapshotPlugin],
        assets: w.ctx.workspacePersistence.assets,
      });
      try {
        await restored.snapshot.restore(snapshot);
        await restored.mutation.apply({
          base: [restored.features.snapshot(target)],
          changes: [add],
        });
        expect(restored.features.ids(target).items).toEqual([7, 10]);
      } finally {
        await restored.dispose();
      }
    } finally {
      await w.dispose();
    }
  });
  it('releases outstanding transaction leases when its provider is removed', async () => {
    const w = await createWorkspace();
    try {
      await w.addSource('a', points);
      const handle = w.use(mutationPlugin);
      await handle.ready;
      const target: FeatureRef = {
        sourceId: 'a',
        dataLayerId: w.getSource('a')!.getLayers()[0].id,
        featureId: 7,
      };
      const tx = w.mutation.begin();
      expect(Object.keys(tx).sort()).toEqual([
        'commit',
        'getProperties',
        'id',
        'rollback',
        'stage',
      ]);
      await tx.stage({ type: 'attribute.update', target, set: { name: 'pending' } });
      await handle.dispose();
      await expect(tx.commit()).rejects.toMatchObject({ code: 'SERVICE_DISPOSED' });
      expect(w.getProperties(target).name).toBe('old');
      await w.removeSource('a');
    } finally {
      await w.dispose();
    }
  });
  it('authorizes every source before resolving a private asset', async () => {
    const resolver = vi.fn(() => {
      throw new Error('not reachable');
    });
    const w = await createWorkspace({
      plugins: [mutationPlugin],
      authorize: ({ action, sourceIds }) => action !== 'edit' || !sourceIds?.includes('b'),
      datasetResolver: resolver,
    });
    try {
      await w.addSources([
        { id: 'a', ...points },
        { id: 'b', ...points },
      ]);
      const ref = w.features.snapshot({
        sourceId: 'a',
        dataLayerId: w.getSource('a')!.getLayers()[0].id,
      });
      await expect(
        w.mutation.apply({
          base: [ref],
          changes: [{ type: 'dataset.replace', target: { datasetId: ref.datasetId }, asset }],
        }),
      ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      expect(resolver).not.toHaveBeenCalled();
    } finally {
      await w.dispose();
    }
  });
  it('does not resurrect stale layer handles when redoing an import', async () => {
    const w = await createWorkspace({ preset: editorPreset });
    try {
      await w.addSource('a', points);
      const old = w.getSource('a')!;
      const token = w.sources.getVersion('a');
      expect(await w.history.undoAsync()).toBe(true);
      expect(await w.history.redoAsync()).toBe(true);
      expect(w.sources.isCurrent(token)).toBe(false);
      expect(() => old.getLayers()).toThrowError(
        expect.objectContaining({ code: 'STALE_REFERENCE' }),
      );
      expect(await w.history.undoAsync()).toBe(true);
    } finally {
      await w.dispose();
    }
  });
});
