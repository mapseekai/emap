import type { EditCompensation } from '../../../domain/edit/edit-command';
import { describe, expect, it, vi } from 'vitest';
import { getDefaultMapshaperAdapter } from '../../../integrations/mapshaper/adapter';
import type { PackedSession, ParsedCommand } from '../../../shared/types/mapshaper-commands';
import type { MapshaperDataset } from '../../../shared/types/mapshaper-types';
import { DatasetReplaceSelectionCommand } from '../../../domain/edit/commands/dataset-replace-selection';
import { EditHistory } from '../../../domain/edit/edit-history';
import { Selection } from '../selection';
import { Err } from '../../../shared/op-result';
import { TopologySource } from '../topology-source';
import { beginEditTransaction } from '../../../domain/edit/transaction';
import { LayerRegistry } from '../layer-registry';
import { asMutableTopologySource } from '../../../domain/source/source';
import { MapshaperOps } from '../mapshaper-ops';
import { scopedOperationHost } from '../operation-scope';
import type { EmapHostInternal } from '../emap-host';
import {
  _runPreparedDatasetMutation,
  _runDatasetCommandParsed,
  _runPreparedEditCommand,
  _runPreparedEditCommandMany,
  enqueueMultiSourceOperation,
  inferEffectForHeads,
} from './_runner';
import * as runnerModule from './_runner';
import { MapshaperWorkerPool } from '../../core/mapshaper-worker-pool';
import { TasklaneTestWorker, flushTasks } from '../../../../test/utils/tasklane-worker';

describe('dataset command selection history', () => {
  function setup(crs?: string) {
    const source = new TopologySource('s');
    source.setDataset({
      info: crs ? { crs_string: crs } : undefined,
      layers: [
        {
          name: 'points',
          geometry_type: 'point',
          shapes: [[[1, 1]], [[2, 2]]],
          data: getDefaultMapshaperAdapter().createDataTable([{ rank: 2 }, { rank: 1 }]),
        },
      ],
    });
    const sources = new Map([['s', asMutableTopologySource(source)]]);
    const selection = new Selection();
    const history = new EditHistory();
    const host = {
      _removed: false,
      _activeTransaction: null,
      _sources: sources,
      _selection: selection,
      _history: history,
      _workerMode: false,
      layers: new LayerRegistry(sources),
      _allowExpressionEvaluation: () => true,
      _invalidateShapeCachesForSources: vi.fn(),
      _scheduleRender: vi.fn(),
      _fireHistoryChange: vi.fn(),
      _fireSelectionChange: vi.fn(),
      fire: vi.fn(),
    } as unknown as EmapHostInternal;
    return { source, selection, history, host, ops: new MapshaperOps(host) };
  }

  const ref = { source: 's', layer: 'points', id: 0 };

  function usePackedWorker(host: EmapHostInternal): void {
    const adapter = getDefaultMapshaperAdapter();
    Object.assign(host, {
      _workerMode: true,
      _workerPool: {
        reserveId: () => 1,
        async dispatchPreparedWithId(
          _id: number,
          commands: ParsedCommand[],
          prepare: () => Promise<PackedSession>,
        ) {
          const { datasets } = await adapter.restoreSessionData(await prepare());
          const result = await adapter.runOnDatasetParsed(commands, datasets[0]);
          return adapter.exportDatasetsToPack([result], { compact: false });
        },
      },
    });
  }

  it.each([
    ['EPSG:4326', false],
    ['EPSG:3857', false],
    ['EPSG:4326', true],
    ['EPSG:3857', true],
  ] as const)('shifts %s coordinates while preserving the CRS label and selection (Worker: %s)', async (crs, worker) => {
    const { source, host, selection, ops } = setup(crs);
    selection.apply([ref], 'replace');
    if (worker) usePackedWorker(host);

    await expect(
      ops.affineLayer({ source: 's', target: 'points', shift: [1, 2] }),
    ).resolves.toMatchObject({ ok: true });

    expect(source.getLayers()[0].shapes).toEqual([[[2, 3]], [[3, 4]]]);
    expect(source.getDataset()!.info!.crs_string).toBe(crs);
    expect(source.getCRS()).toBe(crs);
    expect(selection.getAll()).toEqual([ref]);
  });

  it('keeps the new CRS when a Worker command sequence also shifts and filters shapes', async () => {
    const { source, host, selection } = setup('EPSG:4326');
    selection.apply([ref], 'replace');
    usePackedWorker(host);

    const result = await _runDatasetCommandParsed(
      host,
      's',
      [
        { name: 'affine', options: { shift: ['1', '2'] } },
        { name: 'proj', options: { crs: 'webmercator' } },
        { name: 'filter', options: { expression: 'rank === 2' } },
      ],
      'Shift, project and filter points',
    );

    expect(result).toMatchObject({ ok: true });
    expect(source.getLayers()[0].shapes).toHaveLength(1);
    expect(source.getLayers()[0].shapes?.[0]).toEqual([
      [expect.closeTo(222638.98159), expect.closeTo(334111.1714)],
    ]);
    expect(source.getCRS()).toBe('EPSG:3857');
    expect(selection.getAll()).toEqual([]);
  });

  it('commits already queued edits and rejects edits submitted while committing', async () => {
    const { source, history, host, ops } = setup();
    const tx = beginEditTransaction(host);
    const filter = () =>
      ops.filterFeatures({ source: 's', target: 'points', expression: 'rank === 1' });
    const accepted = filter();
    const finished = tx.commit('Filter once');
    const late = filter();
    expect(tx.isOpen).toBe(false);
    expect(() => tx.rollback()).toThrow();
    await expect(tx.commit('Second commit')).rejects.toThrow();
    await expect(late).resolves.toMatchObject({
      ok: false,
      error: { kind: 'validation', field: 'transaction' },
    });
    await expect(accepted).resolves.toMatchObject({ ok: true });
    await expect(finished).resolves.toMatchObject({ ok: true });
    expect(source.getDataset()?.layers[0]?.shapes).toHaveLength(1);
    expect(history.undo()?.label).toBe('Filter once');
    expect(source.getDataset()?.layers[0]?.shapes).toHaveLength(2);
  });

  it('cancels a running worker and skips queued work on rollback', async () => {
    const { host, source, history, ops } = setup();
    const pool = new MapshaperWorkerPool({
      workerUrl: 'worker.js',
      WorkerCtor: TasklaneTestWorker as unknown as typeof Worker,
    });
    TasklaneTestWorker.instances = [];
    Object.assign(host, { _workerPool: pool, _workerMode: true });
    const original = source.getDataset();
    const tx = beginEditTransaction(host);
    try {
      const sort = () => ops.sortFeatures({ source: 's', target: 'points', expression: 'rank' });
      const running = sort();
      await vi.waitFor(() => expect(TasklaneTestWorker.instances.at(-1)?.requests).toHaveLength(1));
      const worker = TasklaneTestWorker.instances.at(-1)!;
      const queued = sort();
      tx.rollback();
      for (const result of await Promise.all([running, queued])) {
        expect(result).toMatchObject({
          ok: false,
          error: { kind: 'stale-operation', sourceId: 's' },
        });
      }
      expect(worker.terminate).toHaveBeenCalledOnce();
      expect(TasklaneTestWorker.instances.flatMap((item) => item.requests)).toHaveLength(1);
      expect(source.getDataset()).toBe(original);
      expect(history.size()).toBe(0);
    } finally {
      pool.destroy();
      await pool.closed;
    }
  });

  it.each([
    'caller',
    'parent',
  ] as const)('bridges %s scope cancellation to its worker without changing data, selection or history', async (cancelledScope) => {
    const { host, source, selection, history, ops } = setup();
    const pool = new MapshaperWorkerPool({
      workerUrl: 'worker.js',
      WorkerCtor: TasklaneTestWorker as unknown as typeof Worker,
    });
    TasklaneTestWorker.instances = [];
    Object.assign(host, { _workerPool: pool, _workerMode: true });
    selection.apply([ref], 'replace');
    const original = source.getDataset();
    const controller = new AbortController();
    const parent = new AbortController();
    const removals = [parent, controller].map((source) =>
      vi.spyOn(source.signal, 'removeEventListener'),
    );
    const adapter = getDefaultMapshaperAdapter();
    const restored = vi.spyOn(adapter, 'restoreSessionData');
    try {
      const work = ops
        .withSignal(parent.signal)
        .withSignal(controller.signal)
        .sortFeatures({ source: 's', target: 'points', expression: 'rank' });
      await vi.waitFor(() => expect(TasklaneTestWorker.instances.at(-1)?.requests).toHaveLength(1));
      const worker = TasklaneTestWorker.instances.at(-1)!;
      (cancelledScope === 'parent' ? parent : controller).abort();
      expect(await work).toMatchObject({ ok: false, error: { kind: 'host-removed' } });
      expect(worker.terminate).toHaveBeenCalledOnce();
      expect(restored).not.toHaveBeenCalled();
      expect(source.getDataset()).toBe(original);
      expect(selection.getAll()).toEqual([ref]);
      expect(history.size()).toBe(0);
      for (const remove of removals)
        expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
      Object.assign(host, { _workerMode: false });
      expect(
        (
          await ops
            .withSignal(new AbortController().signal)
            .sortFeatures({ source: 's', target: 'points', expression: 'rank' })
        ).ok,
      ).toBe(true);
      await flushTasks();
      expect(
        (
          await ops
            .withSignal(parent.signal)
            .withSignal(controller.signal)
            .sortFeatures({ source: 's', target: 'points', expression: 'rank' })
        ).ok,
      ).toBe(false);
      expect(history.size()).toBe(1);
    } finally {
      restored.mockRestore();
      pool.destroy();
      await pool.closed;
    }
  });

  it('restores the pre-sort selection on undo and clears a new selection on redo', async () => {
    const { source, selection, history, host, ops } = setup();
    selection.apply([ref], 'replace');
    expect((await ops.sortFeatures({ source: 's', target: 'points', expression: 'rank' })).ok).toBe(
      true,
    );
    expect(selection.getAll()).toEqual([]);
    expect(source.getDataset()!.layers[0].shapes![0]).toEqual([[2, 2]]);

    const command = history.undo() as DatasetReplaceSelectionCommand;
    command.publish();
    expect(source.getDataset()!.layers[0].shapes![0]).toEqual([[1, 1]]);
    expect(selection.getAll()).toEqual([ref]);
    expect(host._fireSelectionChange).toHaveBeenLastCalledWith({
      changed: true,
      added: [ref],
      removed: [],
    });

    selection.apply([{ ...ref, id: 1 }], 'replace');
    (history.redo() as DatasetReplaceSelectionCommand).publish();
    expect(selection.getAll()).toEqual([]);
    expect(host._fireSelectionChange).toHaveBeenLastCalledWith({
      changed: true,
      added: [],
      removed: [{ ...ref, id: 1 }],
    });
  });

  it('restores filtered feature selection through a committed transaction', async () => {
    const { source, selection, history, host, ops } = setup();
    selection.apply([ref], 'replace');
    const transaction = beginEditTransaction(host);
    expect(
      (await ops.filterFeatures({ source: 's', target: 'points', expression: 'rank === 1' })).ok,
    ).toBe(true);
    expect(selection.getAll()).toEqual([]);
    await transaction.commit('Filter points');
    history.undo();
    expect(source.getDataset()!.layers[0].shapes).toHaveLength(2);
    expect(selection.getAll()).toEqual([ref]);
    history.redo();
    expect(source.getDataset()!.layers[0].shapes).toEqual([[[2, 2]]]);
    expect(selection.getAll()).toEqual([]);
  });

  it.each([
    'attribute-only',
    'crs-only',
  ] as const)('does not reset later selections for %s undo/redo', async (effect) => {
    const { selection, history, host } = setup();
    selection.apply([ref], 'replace');
    expect(
      (await runnerModule._runDatasetTransform(host, 's', 'Preserve selection', effect, () => {}))
        .ok,
    ).toBe(true);
    expect(selection.getAll()).toEqual([ref]);
    const later = { ...ref, id: 1 };
    selection.apply([later], 'replace');
    history.undo();
    expect(selection.getAll()).toEqual([later]);
    history.redo();
    expect(selection.getAll()).toEqual([later]);
  });
});

describe('inferEffectForHeads (PR-10)', () => {
  it.each([
    [['target', 'clip'], 'shape-count'],
    [['target', 'erase'], 'shape-count'],
    [['target', 'dissolve'], 'shape-count'],
    [['target', 'dissolve2'], 'shape-count'],
    [['target', 'explode'], 'shape-count'],
    [['target', 'filter'], 'shape-count'],
    [['target', 'drop'], 'shape-count'],
    [['target', 'buffer'], 'shape-count'],
    [['target', 'mosaic'], 'shape-count'],
    [['target', 'union'], 'shape-count'],
    [['split-selected'], 'shape-count'],
    [['fill-ring'], 'shape-count'],

    [['target', 'clean'], 'topology-only'],
    [['target', 'snap'], 'topology-only'],
    [['target', 'simplify'], 'topology-only'],

    [['target', 'each'], 'attribute-only'],
    [['target', 'join'], 'attribute-only'],
    [['target', 'rename-fields'], 'attribute-only'],
    [['target', 'filter-fields'], 'attribute-only'],
    [['target', 'sort'], 'feature-order'],

    [['target', 'proj'], 'crs-only'],
    [['target', 'project'], 'crs-only'],

    [['target', 'each', 'dissolve'], 'shape-count'],
    [['target', 'sort', 'clean'], 'feature-order'],

    [['target', 'fancy-new-op'], 'unknown'],

    [[], 'unknown'],
    [['target'], 'unknown'],
  ])('infers effect for %p as %p', (heads, expected) => {
    expect(inferEffectForHeads(heads)).toBe(expected);
  });
});

describe('prepared dataset mutation runner', () => {
  it('commits the payload and final selection in one history transition', async () => {
    const original = {
      layers: [{ name: 'original', geometry_type: 'polygon', shapes: [null] }],
    } as MapshaperDataset;
    const working = {
      layers: [{ name: 'working', geometry_type: 'polygon', shapes: [null] }],
    } as MapshaperDataset;
    const source = {
      getDataset: vi.fn(() => original),
      setDataset: vi.fn(),
      fire: vi.fn(),
    };
    const selection = new Selection();
    selection.apply([{ source: 'source', layer: 'roads', id: 9 }], 'replace');
    const host = {
      _activeTransaction: null,
      _removed: false,
      _sources: new Map([['source', source]]),
      _history: { push: vi.fn(), isCapturing: () => false },
      _selection: selection,
      _invalidateShapeCachesForSources: vi.fn(),
      _scheduleRender: vi.fn(),
      _fireHistoryChange: vi.fn(),
      _fireSelectionChange: vi.fn(),
      fire: vi.fn(),
    };
    const adapter = getDefaultMapshaperAdapter();
    const copyDataset = vi.spyOn(adapter, 'copyDataset').mockReturnValue(working);
    const refs = [
      { source: 'source', layer: 'roads', id: 0 },
      { source: 'source', layer: 'roads', id: 1 },
    ];

    try {
      const result = await _runPreparedDatasetMutation<{ count: number }>(
        host as never,
        'source',
        (value) => `Split ${value.count} features`,
        (dataset) => {
          dataset.layers[0].name = 'mutated';
          return { value: { count: 2 }, selection: refs };
        },
      );

      expect(result).toEqual({ ok: true, value: { count: 2 } });
      expect(source.setDataset).toHaveBeenCalledWith(working, false);
      expect(host._fireSelectionChange).toHaveBeenCalledTimes(1);
      expect(host._selection.getAll()).toEqual(refs);
      expect(host._history.push).toHaveBeenCalledWith(expect.any(DatasetReplaceSelectionCommand));
      expect(host._history.push.mock.calls[0][0]).toMatchObject({ label: 'Split 2 features' });
    } finally {
      copyDataset.mockRestore();
    }
  });

  it('undoes each cross-source commit to the selection that preceded it', async () => {
    const originalA = {
      layers: [{ name: 'a', geometry_type: 'polygon', shapes: [null] }],
    } as MapshaperDataset;
    const originalB = {
      layers: [{ name: 'b', geometry_type: 'polygon', shapes: [null] }],
    } as MapshaperDataset;
    const sourceA = {
      getDataset: vi.fn(() => originalA),
      setDataset: vi.fn(),
      fire: vi.fn(),
    };
    const sourceB = {
      getDataset: vi.fn(() => originalB),
      setDataset: vi.fn(),
      fire: vi.fn(),
    };
    const selection = new Selection();
    const initialRefs = [{ source: 'a', layer: 'roads', id: 9 }];
    const bRefs = [{ source: 'b', layer: 'roads', id: 1 }];
    const aRefs = [{ source: 'a', layer: 'roads', id: 2 }];
    selection.apply(initialRefs, 'replace');
    const history = { push: vi.fn(), isCapturing: () => false };
    const host = {
      _activeTransaction: null,
      _removed: false,
      _sources: new Map([
        ['a', sourceA],
        ['b', sourceB],
      ]),
      _history: history,
      _selection: selection,
      _invalidateShapeCachesForSources: vi.fn(),
      _scheduleRender: vi.fn(),
      _fireHistoryChange: vi.fn(),
      _fireSelectionChange: vi.fn(),
      fire: vi.fn(),
    };
    const adapter = getDefaultMapshaperAdapter();
    const copyDataset = vi.spyOn(adapter, 'copyDataset').mockImplementation((dataset) => ({
      ...dataset,
      layers: [...dataset.layers],
    }));
    const aStarted = Promise.withResolvers<void>();
    const aResult = Promise.withResolvers<{
      value: { count: number };
      selection: typeof aRefs;
    }>();

    try {
      const pendingA = _runPreparedDatasetMutation(host as never, 'a', 'split A', () => {
        aStarted.resolve();
        return aResult.promise;
      });
      await aStarted.promise;

      await _runPreparedDatasetMutation(host as never, 'b', 'split B', () => ({
        value: { count: 1 },
        selection: bRefs,
      }));
      aResult.resolve({ value: { count: 1 }, selection: aRefs });
      await pendingA;

      const [commitB, commitA] = history.push.mock.calls.map(([command]) => command);
      expect(selection.getAll()).toEqual(aRefs);
      (commitA as DatasetReplaceSelectionCommand).undo();
      expect(selection.getAll()).toEqual(bRefs);
      (commitB as DatasetReplaceSelectionCommand).undo();
      expect(selection.getAll()).toEqual(initialRefs);
    } finally {
      copyDataset.mockRestore();
    }
  });
});

describe('prepared parsed-command runner', () => {
  it('prepares an isolated working copy before parsed command dispatch', async () => {
    type PreparedRunner = (
      host: unknown,
      sourceId: string,
      commands: Array<{ name: string; options: Record<string, unknown> }>,
      label: string,
      prepare: (working: MapshaperDataset, original: MapshaperDataset) => void,
    ) => Promise<unknown>;
    const candidate = Reflect.get(runnerModule, '_runPreparedDatasetCommandParsed') as unknown;
    expect(candidate).toBeTypeOf('function');
    if (typeof candidate !== 'function') return;
    const runPrepared = candidate as PreparedRunner;

    const original = {
      layers: [{ name: 'original', geometry_type: 'polygon', shapes: [null] }],
    } as MapshaperDataset;
    const working = {
      layers: [{ name: 'working', geometry_type: 'polygon', shapes: [null] }],
    } as MapshaperDataset;
    const after = {
      layers: [{ name: 'after', geometry_type: 'polygon', shapes: [null] }],
    } as MapshaperDataset;
    const source = {
      getDataset: vi.fn(() => original),
      setDataset: vi.fn(),
      fire: vi.fn(),
    };
    const host = {
      _activeTransaction: null,
      _removed: false,
      _sources: new Map([['source', source]]),
      _workerPool: null,
      _workerMode: false,
      _workerThreshold: 50_000,
      _history: { push: vi.fn(), isCapturing: () => false },
      _selection: new Selection(),
      _invalidateShapeCachesForSources: vi.fn(),
      _scheduleRender: vi.fn(),
      _fireHistoryChange: vi.fn(),
      _fireSelectionChange: vi.fn(),
      fire: vi.fn(),
    };
    const adapter = getDefaultMapshaperAdapter();
    const copyDataset = vi.spyOn(adapter, 'copyDataset').mockReturnValue(working);
    let dispatched: MapshaperDataset | undefined;
    const runOnDatasetParsed = vi
      .spyOn(adapter, 'runOnDatasetParsed')
      .mockImplementation(async (_commands, dataset) => {
        dispatched = dataset;
        return after;
      });
    const prepare = vi.fn((dataset: MapshaperDataset) => {
      dataset.layers[0].name = 'prepared';
    });

    try {
      const result = await runPrepared(
        host,
        'source',
        [{ name: 'filter', options: { remove_empty: true } }],
        'Prepared command',
        prepare,
      );

      expect(result).toEqual({ ok: true, value: undefined });
      expect(prepare).toHaveBeenCalledWith(working, original);
      expect(dispatched).toBe(working);
      expect(dispatched?.layers[0].name).toBe('prepared');
      expect(original.layers[0].name).toBe('original');
      expect(source.setDataset).toHaveBeenCalledWith(after, false);
    } finally {
      copyDataset.mockRestore();
      runOnDatasetParsed.mockRestore();
    }
  });
});

describe('worker dataset command runner', () => {
  it('rejects stale worker results after an attributeVersion change', async () => {
    const original = { layers: [], editVersion: 0, attributeVersion: 0 } as MapshaperDataset;
    const working = { layers: [] } as MapshaperDataset;
    const after = { layers: [] } as MapshaperDataset;
    const source = {
      getDataset: () => original,
      setDataset: vi.fn(),
    };
    const workerStarted = Promise.withResolvers<void>();
    const workerResult = Promise.withResolvers<unknown>();
    const host = {
      _activeTransaction: null,
      _removed: false,
      _sources: new Map([['s', source]]),
      _workerPool: {
        reserveId: () => 1,
        dispatchPreparedWithId: vi.fn(() => {
          workerStarted.resolve();
          return workerResult.promise;
        }),
      },
      _workerMode: true,
      _workerThreshold: 0,
      _history: { push: vi.fn(), isCapturing: () => false },
      _selection: { clear: () => null },
      _invalidateShapeCachesForSources: vi.fn(),
      _scheduleRender: vi.fn(),
      _fireHistoryChange: vi.fn(),
      _fireSelectionChange: vi.fn(),
      fire: vi.fn(),
    };
    const adapter = getDefaultMapshaperAdapter();
    const copyDataset = vi.spyOn(adapter, 'copyDataset').mockReturnValue(working);
    const exportDatasetsToPack = vi
      .spyOn(adapter, 'exportDatasetsToPack')
      .mockResolvedValue({ datasets: [] } as never);
    const restoreSessionData = vi
      .spyOn(adapter, 'restoreSessionData')
      .mockResolvedValue({ datasets: [after] } as never);

    try {
      const pending = _runDatasetCommandParsed(
        host as never,
        's',
        [{ name: 'dissolve', options: {} }],
        'Dissolve',
      );
      await workerStarted.promise;
      original.attributeVersion = (original.attributeVersion ?? 0) + 1;
      workerResult.resolve({});

      await expect(pending).resolves.toMatchObject({
        ok: false,
        error: { kind: 'stale-operation' },
      });
      expect(source.setDataset).not.toHaveBeenCalled();
    } finally {
      copyDataset.mockRestore();
      exportDatasetsToPack.mockRestore();
      restoreSessionData.mockRestore();
    }
  });
});

describe('_runPreparedEditCommand', () => {
  function makeHost(source: any) {
    return {
      _removed: false,
      _sources: new Map([['s', source]]),
      _selection: new Selection(),
      _history: new EditHistory(),
      _activeTransaction: null,
      _scheduleRender: vi.fn(),
      _fireHistoryChange: vi.fn(),
      _fireSelectionChange: vi.fn(),
      _invalidateShapeCachesForSources: vi.fn(),
      _clearSpatialIndexesForSources: vi.fn(),
      fire: vi.fn(),
    } as any;
  }

  it('runs planner on the live dataset, commits the command, publishes once', async () => {
    const dataset = { layers: [], arcs: null, editVersion: 0 };
    const source = { getDataset: () => dataset, fire: vi.fn(), markDisplayArcsDirty: vi.fn() };
    const host = makeHost(source);
    const command = { do: vi.fn(), undo: vi.fn(), publish: vi.fn(), label: 'X' };
    const result = await _runPreparedEditCommand(
      host as any,
      's',
      'X',
      (planned, plannedSource) => {
        expect(planned).toBe(dataset);
        expect(plannedSource).toBe(source);
        return { value: 42, command, affectedSourceIds: ['s'] };
      },
    );
    expect(result).toEqual({ ok: true, value: 42 });
    expect(command.do).toHaveBeenCalledTimes(1);
    expect(command.publish).toHaveBeenCalledTimes(1);
    expect(host._history.size()).toBe(1);
    expect(host._fireHistoryChange).toHaveBeenCalledTimes(1);
    expect(host._invalidateShapeCachesForSources).not.toHaveBeenCalled();
    expect(host._scheduleRender).not.toHaveBeenCalled();
  });

  it('rejects an edit to an unlocked source before applying or capturing it', async () => {
    const dataset = { layers: [], arcs: null };
    const host = makeHost({ getDataset: () => dataset });
    host._activeTransaction = {
      isOpen: true,
      captureFirstTouch: vi.fn(),
      trackOperation: vi.fn(),
    };
    const command = { do: vi.fn(), undo: vi.fn(), publish: vi.fn() };

    const result = await _runPreparedEditCommand(host, 's', 'Edit', () => ({
      value: undefined,
      command,
      affectedSourceIds: ['s', 'other'],
    }));

    expect(result).toMatchObject({ ok: false, error: { kind: 'validation', field: 'source' } });
    expect(host._activeTransaction.captureFirstTouch).not.toHaveBeenCalled();
    expect(command.do).not.toHaveBeenCalled();
    expect(command.publish).not.toHaveBeenCalled();
    expect(host._history.size()).toBe(0);
  });

  it('returns planner failure without touching history', async () => {
    const dataset = { layers: [], arcs: null };
    const source = { getDataset: () => dataset };
    const host = makeHost(source);
    const result = await _runPreparedEditCommand(host as any, 's', 'X', () =>
      Err.validation('ring', 'nope'),
    );
    expect(result.ok).toBe(false);
    expect(host._history.size()).toBe(0);
  });

  it('rejects with stale-operation when editVersion changed during planning', async () => {
    const dataset: any = { layers: [], arcs: null, editVersion: 0 };
    const source = { getDataset: () => dataset };
    const host = makeHost(source);
    const command = { do: vi.fn(), undo: vi.fn() };
    const result = await _runPreparedEditCommand(host as any, 's', 'X', () => {
      dataset.editVersion = 1;
      return { value: undefined, command, affectedSourceIds: ['s'] };
    });
    expect(result).toMatchObject({ ok: false, error: { kind: 'stale-operation' } });
    expect(command.do).not.toHaveBeenCalled();
    expect(host._history.size()).toBe(0);
  });

  it('rejects with stale-operation when attributeVersion changed during planning', async () => {
    const dataset = { layers: [], arcs: null, editVersion: 0, attributeVersion: 0 };
    const source = { getDataset: () => dataset };
    const host = makeHost(source);
    const command = { do: vi.fn(), undo: vi.fn() };
    const result = await _runPreparedEditCommand(host, 's', 'X', () => {
      dataset.attributeVersion = 1;
      return { value: undefined, command, affectedSourceIds: ['s'] };
    });
    expect(result).toMatchObject({ ok: false, error: { kind: 'stale-operation' } });
  });

  it('compensates a throwing edit and reports a mapshaper error without pushing history', async () => {
    const dataset = { layers: [], arcs: null };
    const source = { getDataset: () => dataset };
    const host = makeHost(source);
    let applied = false;
    const restore = vi.fn(() => {
      applied = false;
    });
    const command = {
      do: vi.fn((onFailure?: EditCompensation) => {
        onFailure?.(restore);
        applied = true;
        throw new Error('boom');
      }),
      undo: vi.fn(),
    };
    const result = await _runPreparedEditCommand(host as any, 's', 'X', () => ({
      value: undefined,
      command,
      affectedSourceIds: ['s'],
    }));
    expect(result).toMatchObject({ ok: false, error: { kind: 'mapshaper' } });
    expect(restore).toHaveBeenCalledOnce();
    expect(applied).toBe(false);
    expect(command.undo).not.toHaveBeenCalled();
    expect(host._history.size()).toBe(0);
  });

  it('diverts the command into an active transaction capture buffer', async () => {
    const dataset = { layers: [], arcs: null };
    const source = { getDataset: () => dataset };
    const host = makeHost(source);
    host._history.beginCapture();
    host._activeTransaction = {
      isOpen: true,
      captureFirstTouch: vi.fn(),
      trackOperation: vi.fn(),
    };
    const command = { do: vi.fn(), undo: vi.fn(), publish: vi.fn() };
    const result = await _runPreparedEditCommand(host as any, 's', 'X', () => ({
      value: undefined,
      command,
      affectedSourceIds: ['s'],
    }));
    expect(result.ok).toBe(true);
    expect(host._history.size()).toBe(0);
    expect(host._history.endCapture()).toEqual([command]);
    expect(host._fireHistoryChange).not.toHaveBeenCalled();
    expect(host._activeTransaction.captureFirstTouch).toHaveBeenCalledWith('s', dataset);
  });
});

describe('multi-source direct edit runner', () => {
  function makeHost(sources: Map<string, unknown>) {
    return {
      _removed: false,
      _sources: sources,
      _selection: new Selection(),
      _history: new EditHistory(),
      _activeTransaction: null,
      _scheduleRender: vi.fn(),
      _fireHistoryChange: vi.fn(),
      _fireSelectionChange: vi.fn(),
      _invalidateShapeCachesForSources: vi.fn(),
      _clearSpatialIndexesForSources: vi.fn(),
      fire: vi.fn(),
    } as any;
  }

  it('serializes intersecting source sets without blocking a disjoint operation', async () => {
    const host = makeHost(new Map());
    const releaseFirst = Promise.withResolvers<void>();
    const startedFirst = Promise.withResolvers<void>();
    const events: string[] = [];
    const first = enqueueMultiSourceOperation(host, ['a', 'b'], async () => {
      events.push('first:start');
      startedFirst.resolve();
      await releaseFirst.promise;
      events.push('first:end');
    });
    await startedFirst.promise;
    const overlapping = enqueueMultiSourceOperation(host, ['b', 'c'], async () => {
      events.push('overlap:start');
    });
    const disjoint = enqueueMultiSourceOperation(host, ['d'], async () => {
      events.push('disjoint:start');
    });

    await disjoint;
    expect(events).toEqual(['first:start', 'disjoint:start']);
    releaseFirst.resolve();
    await Promise.all([first, overlapping]);
    expect(events).toEqual(['first:start', 'disjoint:start', 'first:end', 'overlap:start']);
  });

  it('serializes overlapping work through separate cancellation scopes', async () => {
    const host = makeHost(new Map());
    const a = scopedOperationHost(host, new AbortController().signal);
    const b = scopedOperationHost(host, new AbortController().signal);
    const releaseFirst = Promise.withResolvers<void>();
    const events: string[] = [];
    const first = enqueueMultiSourceOperation(a, ['source'], async () => {
      events.push('first:start');
      await releaseFirst.promise;
      events.push('first:end');
    });
    const second = enqueueMultiSourceOperation(b, ['source'], async () => {
      events.push('second:start');
    });

    releaseFirst.resolve();
    await Promise.all([first, second]);

    expect(events).toEqual(['first:start', 'first:end', 'second:start']);
  });

  it('releases overlapping sources after reporting an operation failure', async () => {
    const host = makeHost(new Map());
    const started = Promise.withResolvers<void>();
    const run = Promise.withResolvers<void>();
    const error = new Error('write failed');
    const first = enqueueMultiSourceOperation(host, ['a', 'b'], async () => {
      started.resolve();
      await run.promise;
    });
    const failure = expect(first).rejects.toBe(error);
    await started.promise;
    const next = enqueueMultiSourceOperation(host, ['b', 'c'], async () => 'written');
    run.reject(error);

    await failure;
    await expect(next).resolves.toBe('written');
  });

  it('leaves all sources unchanged when one queued registration is replaced', async () => {
    const datasetA = { layers: [], arcs: null };
    const datasetB = { layers: [], arcs: null };
    const state = { a: 0, b: 0 };
    const host = makeHost(
      new Map([
        ['a', { getDataset: () => datasetA }],
        ['b', { getDataset: () => datasetB }],
      ]),
    );
    const gate = Promise.withResolvers<void>();
    const preceding = enqueueMultiSourceOperation(host, ['b'], () => gate.promise);
    const edit = _runPreparedEditCommandMany(host, ['a', 'b'], 'Edit both', (sourceId) => {
      const key = sourceId === 'a' ? 'a' : 'b';
      return {
        value: sourceId,
        command: {
          do() {
            state[key] = 1;
          },
          undo() {
            state[key] = 0;
          },
        },
        affectedSourceIds: [sourceId],
      };
    });
    host._sources.set('b', new TopologySource('b'));
    const replacement = host._sources.get('b');
    replacement?.setDataset(datasetB, false);
    gate.resolve();
    await preceding;

    await expect(edit).resolves.toMatchObject({
      ok: false,
      error: { kind: 'stale-operation', sourceId: 'b' },
    });
    expect(state).toEqual({ a: 0, b: 0 });
    expect(host._history.canUndo()).toBe(false);
  });

  it('checks every unique source after planning before any child command runs', async () => {
    const datasetA: any = { layers: [], arcs: null, editVersion: 0 };
    const datasetB = { layers: [], arcs: null, editVersion: 0 };
    const commandA = { do: vi.fn(), undo: vi.fn() };
    const commandB = { do: vi.fn(), undo: vi.fn() };
    const host = makeHost(
      new Map([
        ['a', { getDataset: () => datasetA }],
        ['b', { getDataset: () => datasetB }],
      ]),
    );
    const plannedIds: string[] = [];

    const result = await _runPreparedEditCommandMany(
      host,
      ['a', 'b', 'a'],
      'Reshape',
      (sourceId) => {
        plannedIds.push(sourceId);
        if (sourceId === 'b') datasetA.editVersion += 1;
        return {
          value: sourceId,
          command: sourceId === 'a' ? commandA : commandB,
          affectedSourceIds: [sourceId],
        };
      },
    );

    expect(plannedIds).toEqual(['a', 'b']);
    expect(result).toMatchObject({ ok: false, error: { kind: 'stale-operation' } });
    expect(commandA.do).not.toHaveBeenCalled();
    expect(commandB.do).not.toHaveBeenCalled();
    expect(host._history.size()).toBe(0);
  });

  it('restores completed children after a failed compensation', async () => {
    const datasetA = { layers: [], arcs: null };
    const datasetB = { layers: [], arcs: null };
    const commandA = { do: vi.fn(), undo: vi.fn(), publish: vi.fn() };
    const original = new Error('boom');
    const failedRestore = new Error('cannot restore');
    const compensate = vi.fn(() => {
      throw failedRestore;
    });
    const commandB = {
      do: vi.fn((onFailure?: EditCompensation) => {
        onFailure?.(compensate);
        throw original;
      }),
      undo: vi.fn(),
      publish: vi.fn(),
    };
    const host = makeHost(
      new Map([
        ['a', { getDataset: () => datasetA }],
        ['b', { getDataset: () => datasetB }],
      ]),
    );

    const result = await _runPreparedEditCommandMany(host, ['a', 'b'], 'Reshape', (sourceId) => ({
      value: sourceId,
      command: sourceId === 'a' ? commandA : commandB,
      affectedSourceIds: [sourceId],
    }));

    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'mapshaper', cause: { errors: [original, failedRestore] } },
    });
    expect(commandA.undo).toHaveBeenCalledOnce();
    expect(compensate).toHaveBeenCalledOnce();
    expect(commandB.undo).not.toHaveBeenCalled();
    expect(host._history.size()).toBe(0);
    expect(host._fireHistoryChange).not.toHaveBeenCalled();
  });

  it('leaves an atomically rolled-back composite redoable when a later redo child throws', async () => {
    const datasetA = { layers: [], arcs: null };
    const datasetB = { layers: [], arcs: null };
    const state = { a: false, b: false };
    let failRedo = false;
    const commandA = {
      do: vi.fn(() => {
        state.a = true;
      }),
      undo: vi.fn(() => {
        state.a = false;
      }),
    };
    const commandB = {
      do: vi.fn((onFailure?: EditCompensation) => {
        const before = state.b;
        onFailure?.(() => {
          state.b = before;
        });
        state.b = true;
        if (failRedo) throw new Error('redo boom');
      }),
      undo: vi.fn(() => {
        state.b = false;
      }),
    };
    const host = makeHost(
      new Map([
        ['a', { getDataset: () => datasetA }],
        ['b', { getDataset: () => datasetB }],
      ]),
    );
    await _runPreparedEditCommandMany(host, ['a', 'b'], 'Reshape', (sourceId) => ({
      value: sourceId,
      command: sourceId === 'a' ? commandA : commandB,
      affectedSourceIds: [sourceId],
    }));
    host._history.undo();
    failRedo = true;

    expect(() => host._history.redo()).toThrow('redo boom');
    expect(state).toEqual({ a: false, b: false });
    expect(host._history.canRedo()).toBe(true);
  });

  it('restores already-undone children when a later undo child throws', async () => {
    const datasetA = { layers: [], arcs: null };
    const datasetB = { layers: [], arcs: null };
    const state = { a: true, b: true };
    const commandA = {
      do: vi.fn(() => {
        state.a = true;
      }),
      undo: vi.fn(() => {
        throw new Error('undo boom');
      }),
    };
    const commandB = {
      do: vi.fn(() => {
        state.b = true;
      }),
      undo: vi.fn(() => {
        state.b = false;
      }),
    };
    const host = makeHost(
      new Map([
        ['a', { getDataset: () => datasetA }],
        ['b', { getDataset: () => datasetB }],
      ]),
    );
    await _runPreparedEditCommandMany(host, ['a', 'b'], 'Reshape', (sourceId) => ({
      value: sourceId,
      command: sourceId === 'a' ? commandA : commandB,
      affectedSourceIds: [sourceId],
    }));

    expect(() => host._history.undo()).toThrow('undo boom');
    expect(state).toEqual({ a: true, b: true });
    expect(commandB.do).toHaveBeenCalledTimes(2);
    expect(host._history.canUndo()).toBe(true);
    expect(host._history.canRedo()).toBe(false);
  });

  it('returns a no-plan validation without history, publish, or transaction capture', async () => {
    const dataset = { layers: [], arcs: null };
    const host = makeHost(new Map([['a', { getDataset: () => dataset }]]));
    host._activeTransaction = {
      isOpen: true,
      captureFirstTouch: vi.fn(),
      trackOperation: vi.fn(),
    };

    const result = await _runPreparedEditCommandMany(host, ['a'], 'Reshape', () => null);

    expect(result).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(host._history.size()).toBe(0);
    expect(host._fireHistoryChange).not.toHaveBeenCalled();
    expect(host._activeTransaction.captureFirstTouch).not.toHaveBeenCalled();
  });

  it('continues past a validation-only plan and commits another source', async () => {
    const datasetA = { layers: [], arcs: null };
    const datasetB = { layers: [], arcs: null };
    const command = { do: vi.fn(), undo: vi.fn(), publish: vi.fn() };
    const host = makeHost(
      new Map([
        ['a', { getDataset: () => datasetA }],
        ['b', { getDataset: () => datasetB }],
      ]),
    );

    const result = await _runPreparedEditCommandMany(host, ['a', 'b'], 'Reshape', (sourceId) =>
      sourceId === 'a'
        ? Err.validation('geometry', 'invalid')
        : { value: sourceId, command, affectedSourceIds: ['b'] },
    );

    expect(result).toEqual({ ok: true, value: ['b'] });
    expect(command.do).toHaveBeenCalledTimes(1);
    expect(host._history.size()).toBe(1);
  });

  it('captures only sources a planned command declares as affected', async () => {
    const datasetA = { layers: [], arcs: null };
    const datasetB = { layers: [], arcs: null };
    const command = { do: vi.fn(), undo: vi.fn() };
    const host = makeHost(
      new Map([
        ['a', { getDataset: () => datasetA }],
        ['b', { getDataset: () => datasetB }],
      ]),
    );
    host._activeTransaction = {
      isOpen: true,
      captureFirstTouch: vi.fn(),
      trackOperation: vi.fn(),
    };

    await _runPreparedEditCommandMany(host, ['a', 'b'], 'Reshape', (sourceId) =>
      sourceId === 'a' ? { value: undefined, command, affectedSourceIds: ['a'] } : null,
    );

    expect(host._activeTransaction.captureFirstTouch).toHaveBeenCalledTimes(1);
    expect(host._activeTransaction.captureFirstTouch).toHaveBeenCalledWith('a', datasetA);
  });

  it('rejects an affected source that was not locked before any child runs', async () => {
    const dataset = { layers: [], arcs: null };
    const command = { do: vi.fn(), undo: vi.fn() };
    const host = makeHost(new Map([['a', { getDataset: () => dataset }]]));

    const result = await _runPreparedEditCommandMany(host, ['a'], 'Reshape', () => ({
      value: undefined,
      command,
      affectedSourceIds: ['outside'],
    }));

    expect(result).toMatchObject({ ok: false, error: { kind: 'validation', field: 'source' } });
    expect(command.do).not.toHaveBeenCalled();
    expect(host._history.size()).toBe(0);
  });
});
describe('recordCount routing (runner)', () => {
  function makeRecordHost(recordTotal: number, infos: unknown[]) {
    const layer = {
      name: 'l',
      geometry_type: 'polygon',
      shapes: [],
      data: { getRecords: () => Array.from({ length: recordTotal }, () => ({})) },
    };
    const original = { layers: [layer] } as unknown as MapshaperDataset;
    const source = { getDataset: () => original, setDataset: vi.fn() };
    const host = {
      _activeTransaction: null,
      _removed: false,
      _sources: new Map([['s', source]]),
      _workerPool: {
        reserveId: () => 1,
        dispatchPreparedWithId: vi.fn(() => Promise.resolve({})),
      },
      _workerMode: 'auto' as const,
      _workerThreshold: 100,
      _workerRouting: (info: { defaultDecision: boolean }) => {
        infos.push(info);
        return info.defaultDecision;
      },
      _history: { push: vi.fn(), isCapturing: () => false },
      _selection: new Selection(),
      _invalidateShapeCachesForSources: vi.fn(),
      _scheduleRender: vi.fn(),
      _fireHistoryChange: vi.fn(),
      _fireSelectionChange: vi.fn(),
      fire: vi.fn(),
    };
    return { host, original, source };
  }

  it('classify offloads by recordCount and WorkerRoutingFn receives it', async () => {
    const infos: unknown[] = [];
    const { host, original, source } = makeRecordHost(10_000, infos);
    const working = { layers: [...original.layers] } as MapshaperDataset;
    const after = { layers: [] } as unknown as MapshaperDataset;
    const adapter = getDefaultMapshaperAdapter();
    const copyDataset = vi.spyOn(adapter, 'copyDataset').mockReturnValue(working);
    const exportDatasetsToPack = vi
      .spyOn(adapter, 'exportDatasetsToPack')
      .mockResolvedValue({ datasets: [] } as never);
    const restoreSessionData = vi
      .spyOn(adapter, 'restoreSessionData')
      .mockResolvedValue({ datasets: [after] } as never);
    try {
      const res = await _runDatasetCommandParsed(
        host as never,
        's',
        [{ name: 'classify', options: { field: 'pop', breaks: '1,2', save_as: 'fill' } }],
        'Classify',
      );
      expect(res.ok).toBe(true);
      expect(host._workerPool.dispatchPreparedWithId).toHaveBeenCalledTimes(1);
      expect(infos[0]).toMatchObject({
        recordCount: 10_000,
        vertexCount: 0,
        defaultDecision: true,
      });
      expect(source.setDataset).toHaveBeenCalledWith(after, false);
    } finally {
      copyDataset.mockRestore();
      exportDatasetsToPack.mockRestore();
      restoreSessionData.mockRestore();
    }
  });

  it('simplify stays vertex-driven (recordCount does not offload)', async () => {
    const infos: unknown[] = [];
    const { host, original, source } = makeRecordHost(10_000, infos);
    const working = { layers: [...original.layers] } as MapshaperDataset;
    const after = { layers: [] } as unknown as MapshaperDataset;
    const adapter = getDefaultMapshaperAdapter();
    const copyDataset = vi.spyOn(adapter, 'copyDataset').mockReturnValue(working);
    const runOnDataset = vi.spyOn(adapter, 'runOnDatasetParsed').mockResolvedValue(after);
    try {
      const res = await _runDatasetCommandParsed(
        host as never,
        's',
        [{ name: 'simplify', options: { percentage: '10%' } }],
        'Simplify',
      );
      expect(res.ok).toBe(true);
      expect(host._workerPool.dispatchPreparedWithId).not.toHaveBeenCalled();
      expect(runOnDataset).toHaveBeenCalledTimes(1);
      expect(infos[0]).toMatchObject({ recordCount: 10_000, defaultDecision: false });
      expect(source.setDataset).toHaveBeenCalledWith(after, false);
    } finally {
      copyDataset.mockRestore();
      runOnDataset.mockRestore();
    }
  });
});
