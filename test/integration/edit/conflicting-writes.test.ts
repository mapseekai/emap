import { describe, expect, it, vi } from 'vitest';
import { TopologySource } from '../../../src/domain/source/topology-source';
import { getDefaultMapshaperAdapter } from '../../../src/integrations/mapshaper/adapter';
import { Emap } from '../../../src/engine/map/map';
import { enqueueMultiSourceOperation } from '../../../src/engine/map/ops/_runner';
import type { MapshaperDataset } from '../../../src/shared/types/mapshaper-types';
import { createTestAdapter } from '../../utils/fixtures';

function pointDataset(x: number): MapshaperDataset {
  return {
    layers: [{ name: 'points', geometry_type: 'point', shapes: [[[x, 2]]] }],
    info: { crs_string: 'EPSG:4326' },
  };
}

function sourceWithPoint(id: string, x: number) {
  const source = new TopologySource(id);
  source.setDataset(pointDataset(x), false);
  return source;
}

const ref = { source: 's', layer: 'points', id: 0 };
const input = { filename: 'points.geojson', content: new Uint8Array([1]) };

describe('queued source edits', () => {
  it.each([
    'new object',
    'same object',
  ])('rejects queued edits after re-registration with a %s', async (replacement) => {
    const map = await Emap.create({ preset: 'headless' });
    const gate = Promise.withResolvers<void>();
    try {
      const source = sourceWithPoint('s', 1);
      await map.addSource('s', source);
      const preceding = enqueueMultiSourceOperation(map.ctx.host, ['s'], () => gate.promise);
      const edit = map.ops.renameLayer({ source: 's', target: 'points', name: 'renamed' });
      map.removeSource('s');
      const next = replacement === 'same object' ? source : sourceWithPoint('s', 9);
      await map.addSource('s', next);
      gate.resolve();
      await preceding;

      expect(await edit).toMatchObject({
        ok: false,
        error: { kind: 'stale-operation', sourceId: 's' },
      });
      expect(map.layers.resolve('s', 'renamed')).toBeNull();
      expect(map.layers.resolve('s', 'points')?.shapes).toEqual([
        [[replacement === 'same object' ? 1 : 9, 2]],
      ]);
      expect(map.canUndo()).toBe(false);
    } finally {
      gate.resolve();
      await map.dispose();
    }
  });

  it('applies successive edits to the newest dataset of the same registration', async () => {
    const map = await Emap.create({ preset: 'headless' });
    try {
      await map.addSource('s', sourceWithPoint('s', 1));
      const first = map.ops.affineLayer({ source: 's', target: 'points', shift: [2, 0] });
      const second = map.ops.renameLayer({ source: 's', target: 'points', name: 'final' });
      expect(await Promise.all([first, second])).toEqual([{ ok: true }, { ok: true }]);
      expect(map.layers.resolve('s', 'final')?.shapes).toEqual([[[3, 2]]]);
    } finally {
      await map.dispose();
    }
  });
});

describe('live editing previews', () => {
  it('admits at most one preview per source and preserves disjoint previews', async () => {
    const map = await Emap.create({ preset: 'headless' });
    try {
      await map.addSource('s', sourceWithPoint('s', 1));
      await map.addSource('other', sourceWithPoint('other', 3));
      map.select([ref]);
      const translate = map.editSession.beginTranslateSession();
      expect(translate).not.toBeNull();
      translate?.move(1, 0);

      expect(map.editSession.beginAffineSession([0, 0])).toBeNull();
      map.select([{ ...ref, source: 'other' }]);
      const disjoint = map.editSession.beginAffineSession([0, 0]);
      expect(disjoint).not.toBeNull();
      disjoint?.applyDelta({ a: 2, b: 0, c: 0, d: 1, tx: 0, ty: 0 });
      translate?.cancel();
      expect(map.layers.resolve('s', 'points')?.shapes).toEqual([[[1, 2]]]);
      expect(map.layers.resolve('other', 'points')?.shapes).toEqual([[[6, 2]]]);
      disjoint?.cancel();
      expect(map.layers.resolve('other', 'points')?.shapes).toEqual([[[3, 2]]]);
      expect(map.canUndo()).toBe(false);
    } finally {
      await map.dispose();
    }
  });

  it('retires a preview before a dataset-copying op and keeps history reversible', async () => {
    const map = await Emap.create({ preset: 'headless' });
    try {
      await map.addSource('s', sourceWithPoint('s', 1));
      map.select([ref]);
      const preview = map.editSession.beginTranslateSession();
      preview?.move(10, 0);
      expect(map.layers.resolve('s', 'points')?.shapes).toEqual([[[11, 2]]]);

      expect(await map.ops.renameLayer({ source: 's', target: 'points', name: 'renamed' })).toEqual(
        {
          ok: true,
        },
      );
      expect(preview?.commit()).toBe(false);
      preview?.cancel();
      expect(map.layers.resolve('s', 'renamed')?.shapes).toEqual([[[1, 2]]]);
      expect(map.undo()).toBe(true);
      expect(map.layers.resolve('s', 'points')?.shapes).toEqual([[[1, 2]]]);
      expect(map.redo()).toBe(true);
      expect(map.layers.resolve('s', 'renamed')?.shapes).toEqual([[[1, 2]]]);
    } finally {
      await map.dispose();
    }
  });

  it('keeps new previews out while a formal edit awaits on the same source', async () => {
    const map = await Emap.create({ preset: 'headless' });
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const adapter = getDefaultMapshaperAdapter();
    const run = adapter.runOnDatasetParsed.bind(adapter);
    const delayed = vi
      .spyOn(adapter, 'runOnDatasetParsed')
      .mockImplementationOnce(async (...args) => {
        started.resolve();
        await gate.promise;
        return run(...args);
      });
    try {
      await map.addSource('s', sourceWithPoint('s', 1));
      const editing = map.ops.renameLayer({ source: 's', target: 'points', name: 'renamed' });
      await Promise.race([
        started.promise,
        editing.then(() => {
          throw new Error('operation did not wait for the adapter');
        }),
      ]);
      map.select([ref]);
      expect(map.editSession.beginTranslateSession()).toBeNull();

      gate.resolve();
      await expect(editing).resolves.toMatchObject({ ok: true });
      map.select([{ ...ref, layer: 'renamed' }]);
      const later = map.editSession.beginTranslateSession();
      expect(later).not.toBeNull();
      later?.cancel();
    } finally {
      gate.resolve();
      delayed.mockRestore();
      await map.dispose();
    }
  });

  it('retires the handles of a replaced or removed source', async () => {
    const map = await Emap.create({ preset: 'headless' });
    try {
      const source = sourceWithPoint('s', 1);
      await map.addSource('s', source);
      map.select([ref]);
      const oldLayer = map.layers.resolve('s', 'points');
      const beforeReplace = map.editSession.beginTranslateSession();
      beforeReplace?.move(10, 0);
      await source.replaceDataset(pointDataset(5));
      expect(oldLayer?.shapes).toEqual([[[1, 2]]]);
      expect(beforeReplace?.commit()).toBe(false);
      expect(map.layers.resolve('s', 'points')?.shapes).toEqual([[[5, 2]]]);

      map.select([ref]);
      const beforeRemove = map.editSession.beginTranslateSession();
      beforeRemove?.move(10, 0);
      map.removeSource('s');
      await map.addSource('s', source);
      expect(beforeRemove?.commit()).toBe(false);
      expect(map.layers.resolve('s', 'points')?.shapes).toEqual([[[5, 2]]]);
      expect(map.canUndo()).toBe(false);
    } finally {
      await map.dispose();
    }
  });
});

describe('external source writes', () => {
  it.each([
    false,
    true,
  ])('retires an earlier import even if the latest replacement fails (%s)', async (failReplacement) => {
    const gate = Promise.withResolvers<MapshaperDataset>();
    const source = new TopologySource('s', {
      adapter: createTestAdapter({
        runImport: () => gate.promise,
      }),
    });
    source.setDataset(pointDataset(1), false);
    if (failReplacement) {
      source.setDatasetNormalizer(async () => {
        throw new Error('replacement failed');
      });
    }
    const events: string[] = [];
    source.on<{ reason: string }>('data', ({ reason }) => events.push(reason));
    const importing = source.setData(input);
    const replacing = source.replaceDataset(pointDataset(99));

    if (failReplacement) await expect(replacing).rejects.toThrow('replacement failed');
    else await replacing;
    gate.resolve(pointDataset(2));
    await expect(importing).resolves.toBe(source);
    expect(source.getLayers()[0]?.shapes).toEqual([[[failReplacement ? 1 : 99, 2]]]);
    expect(events).toEqual(failReplacement ? [] : ['replace']);
  });

  it('rejects an older replacement after a newer import commits', async () => {
    const gate = Promise.withResolvers<MapshaperDataset>();
    const replacement = pointDataset(99);
    const source = new TopologySource('s', {
      adapter: createTestAdapter({
        runImport: async () => pointDataset(2),
      }),
    });
    source.setDataset(pointDataset(1), false);
    source.setDatasetNormalizer(async (input) => (input === replacement ? gate.promise : input));
    const events: string[] = [];
    source.on<{ reason: string }>('data', ({ reason }) => events.push(reason));

    const replacing = source.replaceDataset(replacement);
    await source.setData(input);
    gate.resolve(replacement);
    await expect(replacing).rejects.toThrow(/changed/);
    expect(source.getLayers()[0]?.shapes).toEqual([[[2, 2]]]);
    expect(events).toEqual(['load']);
  });

  it.each([
    'replace',
    're-register',
  ])('releases preview ownership when a stale normalization is still pending after %s', async (next) => {
    const map = await Emap.create({ preset: 'headless' });
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    try {
      const source = sourceWithPoint('s', 1);
      await map.addSource('s', source);
      const prepare = source.prepareReprojectDataset.bind(source);
      vi.spyOn(source, 'prepareReprojectDataset').mockImplementationOnce(async (...args) => {
        started.resolve();
        await gate.promise;
        return prepare(...args);
      });
      const replacing = source.replaceDataset({
        ...pointDataset(100),
        info: { crs_string: 'EPSG:3857' },
      });
      void replacing.catch(() => {});
      await Promise.race([
        started.promise,
        replacing.then(() => {
          throw new Error('replacement did not wait for projection');
        }),
      ]);
      if (next === 'replace') await source.replaceDataset(pointDataset(5));
      else {
        map.removeSource('s');
        await map.addSource('s', source);
      }

      map.select([ref]);
      const preview = map.editSession.beginTranslateSession();
      expect(preview).not.toBeNull();
      preview?.cancel();

      gate.resolve();
      await expect(replacing).rejects.toThrow();
    } finally {
      gate.resolve();
      await map.dispose();
    }
  });

  it('cancels a pending import when the source loses its registration', async () => {
    const map = await Emap.create({ preset: 'headless' });
    const gate = Promise.withResolvers<MapshaperDataset>();
    try {
      const source = new TopologySource('s', {
        adapter: createTestAdapter({
          runImport: () => gate.promise,
        }),
      });
      source.setDataset(pointDataset(1), false);
      await map.addSource('s', source);
      const events: string[] = [];
      source.on<{ reason: string }>('data', ({ reason }) => events.push(reason));
      const importing = source.setData(input);
      map.removeSource('s');
      gate.resolve(pointDataset(2));

      await expect(importing).rejects.toThrow(/detached/);
      await map.addSource('s', source);
      expect(map.layers.resolve('s', 'points')?.shapes).toEqual([[[1, 2]]]);
      expect(events).toEqual([]);
    } finally {
      gate.resolve(pointDataset(2));
      await map.dispose();
    }
  });
});
