// @vitest-environment jsdom
import { expect, it, onTestFinished, vi } from 'vitest';
import * as historyBytes from '../../../src/engine/editing/history-bytes';
import { MutationCoordinator } from '../../../src/engine/editing/mutation';
import { VertexEdits } from '../../../src/engine/editing/vertices';
import { Catalog } from '../../../src/engine/workspace/catalog';
import { editingPlugin, editorPreset } from '../../../src/runtime/presets/editor';
import { removePlugin, type WorkspaceOptions, createWorkspace } from '../../../src';
import { CRS, line } from '../../fixtures/workspace/shared-project';
import { mount } from '../sdk/display-host';
import { canvasInput } from '../interaction/canvas-input';

async function prepare(
  authorize?: WorkspaceOptions['authorize'],
  count = 66000,
  wrapper?: 'handle' | 'stage',
) {
  const bind = MutationCoordinator.prototype.bind;
  const rollback = vi.fn();
  const begin = vi.fn();
  const hook = vi.spyOn(MutationCoordinator.prototype, 'bind').mockImplementation(function (
    this: MutationCoordinator,
    caller,
  ) {
    const api = bind.call(this, caller);
    return {
      ...api,
      begin: () => {
        const tx = api.begin();
        begin();
        const close = tx.rollback;
        vi.spyOn(tx, 'rollback').mockImplementation(() => {
          rollback();
          close();
        });
        if (wrapper === 'handle') return { ...tx };
        if (wrapper === 'stage') {
          const stage = tx.stage;
          tx.stage = (input) => stage(input);
        }
        return tx;
      },
    };
  });
  onTestFinished(() => hook.mockRestore());
  const workspace = await createWorkspace({ crs: CRS, preset: editorPreset, authorize });
  onTestFinished(() => workspace.dispose());
  const map = await mount(
    { workspace, instanceId: 'drag-owner', preset: removePlugin(editorPreset, editingPlugin) },
    true,
  );
  const session = map.use(editingPlugin);
  await session.ready;
  const points = Array.from({ length: count }, (_, i) => [100 + i / count, 31]);
  await map.addSources([line('road', points, 'A')]);
  map.addLayer({ id: 'road', type: 'line', source: 'road' });
  canvasInput(map);
  map.jumpTo({ center: [100, 31], scale: 80 });
  vi.advanceTimersToNextFrame();
  await map.history.clear();
  map.tools.activate('vertex');
  const hit = map.editing.nearestVertex(map.project(100, 31))!;
  await map.editing.beginVertex(hit);
  map.editing.preview([100, 30]);
  vi.advanceTimersToNextFrame();
  return { map, workspace, session, hit, begin, rollback };
}

it.each(['cancel', 'revoke', 'unload'] as const)(
  'abandons the overlay without opening a transaction on %s',
  async (action) => {
    const { map, begin, hit, workspace, session } = await prepare();
    if (action === 'cancel') map.editing.cancel();
    if (action === 'revoke') await workspace.invalidateAccess();
    if (action === 'unload') await session.dispose();
    vi.advanceTimersToNextFrame();
    expect(begin).not.toHaveBeenCalled();
    expect(map.features.snapshot(hit.feature)).toEqual(hit.snapshot);
    expect(map.canUndo()).toBe(false);
  },
);

it('keeps the active drag on an unrelated sibling commit and stops it on a conflicting write', async () => {
  const { map, workspace, hit } = await prepare(undefined, 5);
  const peer = await mount({ workspace }, true);
  await peer.addSources([
    {
      ...line(
        'buildings',
        [
          [90, 20],
          [91, 21],
        ],
        'B',
      ),
      target: 'new',
    },
  ]);
  expect(map.editing.previewing).toBe(true);
  const owner = {
    sourceId: 'buildings',
    dataLayerId: peer.getSource('buildings')!.getLayers()[0].id,
    featureId: 'B',
  };
  expect(peer.features.snapshot(owner).datasetId).not.toBe(hit.snapshot.datasetId);
  await peer.mutation.apply({
    base: [peer.features.snapshot(owner)],
    changes: [{ type: 'feature.delete', target: owner }],
  });
  expect(map.editing.previewing).toBe(true);
  expect(peer.features.bounds(hit.feature)?.[1]).toBeCloseTo(31);
  await expect(map.editing.finish()).resolves.toMatchObject({ changed: true });
  expect(peer.features.bounds(hit.feature)?.[1]).toBeCloseTo(30);
  map.jumpTo({ center: [100, 30], scale: 80 });
  vi.advanceTimersToNextFrame();
  const active = map.editing.nearestVertex(map.project(100, 30))!;
  await map.editing.beginVertex(active);
  map.editing.preview([100, 29]);
  await peer.undoAsync();
  expect(map.editing.previewing).toBe(false);
  await expect(map.editing.finish()).resolves.toEqual({ changed: false });
  expect(map.features.bounds(hit.feature)?.[1]).toBeCloseTo(31);
});

it('defers geometry, authorization and publication until release after 200 animation frames', async () => {
  const approval = vi.fn(() => true);
  const { map, hit, begin } = await prepare(approval, 66000);
  const move = vi.spyOn(VertexEdits.prototype, 'apply');
  const publish = vi.spyOn(Catalog.prototype, 'publish');
  const derive = vi.spyOn(Catalog.prototype, 'prepare');
  onTestFinished(() => {
    move.mockRestore();
    publish.mockRestore();
    derive.mockRestore();
  });
  approval.mockClear();
  const brush = map.getContainer().querySelector('canvas')!.getContext('2d')!;
  const segments = vi.mocked(brush.lineTo),
    clear = vi.mocked(brush.clearRect);
  segments.mockClear();
  clear.mockClear();
  const commit = vi.fn();
  map.on('commit', commit);
  for (let frame = 0; frame < 200; frame++) {
    map.editing.preview([100, 30 + frame / 1000]);
    vi.advanceTimersToNextFrame();
  }
  expect(segments).toHaveBeenCalledTimes(200);
  expect(clear).toHaveBeenCalledTimes(200);
  for (const [, , width, height] of clear.mock.calls) {
    expect(width).toBeLessThan(40);
    expect(height).toBeLessThan(105);
  }
  expect(begin).not.toHaveBeenCalled();
  expect(move).not.toHaveBeenCalled();
  expect(approval).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(derive).not.toHaveBeenCalled();
  expect(map.features.snapshot(hit.feature)).toEqual(hit.snapshot);
  expect(map.features.bounds(hit.feature)?.[1]).toBeCloseTo(31);
  expect(map.canUndo()).toBe(false);
  map.editing.preview([100, 30]);
  await expect(map.editing.finish()).resolves.toMatchObject({ changed: true });
  expect(move).toHaveBeenCalledOnce();
  expect(publish).toHaveBeenCalledOnce();
  expect(derive).toHaveBeenCalledOnce();
  expect(commit).toHaveBeenCalledOnce();
  expect(map.features.bounds(hit.feature)?.[1]).toBeCloseTo(30);
  await map.undoAsync();
  expect(map.features.bounds(hit.feature)?.[1]).toBeCloseTo(31);
  await map.redoAsync();
  expect(map.features.bounds(hit.feature)?.[1]).toBeCloseTo(30);
});

it('allows immediate cancellation before authorizing a stationary release', async () => {
  const approval = vi.fn(() => true);
  const { map, hit, rollback } = await prepare(approval);
  vi.advanceTimersToNextFrame();
  approval.mockClear();
  const result = map.editing.finish();
  map.editing.cancel();
  await expect(result).resolves.toEqual({ changed: false });
  expect(approval).not.toHaveBeenCalled();
  expect(rollback).not.toHaveBeenCalled();
  expect(map.features.snapshot(hit.feature)).toEqual(hit.snapshot);
  expect(map.canUndo()).toBe(false);
});

it('ignores transient invalid segments and validates just the final position', async () => {
  const { map, hit } = await prepare();
  const move = vi.spyOn(VertexEdits.prototype, 'apply');
  onTestFinished(() => move.mockRestore());
  const wait = () => {
    vi.advanceTimersToNextFrame();
    vi.advanceTimersToNextFrame();
  };
  wait();
  expect(move).not.toHaveBeenCalled();
  map.editing.preview([100 + 1 / 66000, 31]);
  wait();
  expect(move).not.toHaveBeenCalled();
  expect(map.canUndo()).toBe(false);
  map.editing.preview([100, 34]);
  wait();
  expect(move).not.toHaveBeenCalled();
  map.editing.preview([100, 35]);
  await expect(map.editing.finish()).resolves.toMatchObject({ changed: true });
  expect(move).toHaveBeenCalledOnce();
  expect(map.features.bounds(hit.feature)?.[1]).toBeCloseTo(31);
  expect(map.features.bounds(hit.feature)?.[3]).toBeCloseTo(35);
  await map.undoAsync();
  expect(map.features.bounds(hit.feature)?.[3]).toBeCloseTo(31);
});

it('does not copy on any of 200 preview frames, even when a peer activates its own vertex tool', async () => {
  const { map, workspace, hit } = await prepare(undefined, 66000);
  const peer = await mount({ workspace }, true);
  peer.addLayer({ id: 'peer', type: 'line', source: 'road' });
  const memory = workspace.ctx.workspaceData.catalog.memory;
  let next: IdleRequestCallback | undefined;
  vi.stubGlobal('requestIdleCallback', (fn: IdleRequestCallback) => {
    next = fn;
    return 1;
  });
  vi.stubGlobal('cancelIdleCallback', () => {
    next = undefined;
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const idle = () => {
    const run = next;
    next = undefined;
    if (!run) throw Error('Expected idle callback');
    run({ didTimeout: false, timeRemaining: () => 12 });
  };
  peer.tools.activate('vertex');
  idle();
  const { idleBytes } = memory.stats;
  expect(idleBytes).toBe(0);
  for (let i = 0; i < 200; i++) {
    map.editing.preview([100, 30 + i / 1000]);
    vi.advanceTimersToNextFrame();
  }
  expect(memory.stats.idleBytes).toBe(0);
  expect(map.features.snapshot(hit.feature)).toEqual(hit.snapshot);
  await map.editing.finish();
  vi.advanceTimersToNextFrame();
  idle();
  expect(memory.stats.idleBytes).toBe(66000 * 16 + 32);
  const current = map.editing.nearestVertex(map.project(100, 30.199))!;
  await map.editing.beginVertex(current);
  map.editing.preview([100, 30.5]);
  await map.editing.finish();
  expect(memory.stats.idleHits).toBe(1);
  expect(memory.stats.idleBytes).toBe(66000 * 16 + 32);
  expect(map.features.bounds(hit.feature)?.[1]).toBe(30.5);
  await map.undoAsync();
  expect(map.features.bounds(hit.feature)?.[1]).toBeCloseTo(30.199);
  await map.undoAsync();
  expect(map.features.bounds(hit.feature)?.[1]).toBe(31);
  await peer.dispose();
  await map.dispose();
  expect(next).toBeUndefined();
});

it('copies each mutable column once at release and never during preparation or idle frames', async () => {
  const count = 270000;
  const { map, begin } = await prepare(undefined, count);
  const stage = vi.spyOn(VertexEdits.prototype, 'apply');
  onTestFinished(() => stage.mockRestore());
  const slice = vi.spyOn(Float64Array.prototype, 'slice');
  const set = vi.spyOn(Float64Array.prototype, 'set');
  const copied = () => set.mock.calls.filter(([column]) => column.length === count);
  try {
    map.editing.preview([100, 29]);
    vi.advanceTimersToNextFrame();
    vi.advanceTimersToNextFrame();
    expect(begin).not.toHaveBeenCalled();
    expect(stage).not.toHaveBeenCalled();
    expect(copied()).toHaveLength(0);
    expect(
      slice.mock.instances.filter(
        (column) => column instanceof Float64Array && column.length === count,
      ),
    ).toHaveLength(0);
    await expect(map.editing.finish()).resolves.toMatchObject({ changed: true });
    expect(copied()).toHaveLength(2);
    expect(
      slice.mock.instances.filter(
        (column) => column instanceof Float64Array && column.length === count,
      ),
    ).toHaveLength(0);
  } finally {
    set.mockRestore();
    slice.mockRestore();
  }
  expect(begin).toHaveBeenCalledOnce();
  vi.advanceTimersToNextFrame();
  expect(stage).toHaveBeenCalledOnce();
});

it.each(['handle', 'stage'] as const)(
  'falls back to a checked ordinary edit for a wrapped %s',
  async (wrapper) => {
    const { map, hit, begin, rollback } = await prepare(undefined, 66000, wrapper);
    expect(begin).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
    map.editing.preview([100, 28]);
    vi.advanceTimersToNextFrame();
    await expect(map.editing.finish()).resolves.toMatchObject({ changed: true });
    expect(begin).toHaveBeenCalledOnce();
    expect(rollback).toHaveBeenCalledOnce();
    expect(map.features.bounds(hit.feature)?.[1]).toBeCloseTo(28);
  },
);

it.each(['handle', 'stage'] as const)(
  'cancels the original wrapped %s transaction while the final move awaits permission',
  async (wrapper) => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<boolean>();
    const { map, hit, begin, rollback } = await prepare(
      ({ operation }) => {
        if (operation !== 'mutation.apply') return true;
        entered.resolve();
        return gate.promise;
      },
      66000,
      wrapper,
    );
    const result = map.editing.finish();
    await entered.promise;
    map.editing.cancel();
    gate.resolve(true);
    await expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(begin).toHaveBeenCalledOnce();
    expect(rollback).toHaveBeenCalledOnce();
    expect(map.features.snapshot(hit.feature)).toStrictEqual(hit.snapshot);
    expect(map.canUndo()).toBe(false);
  },
);

it('stages only the final position and cancels the move before any coordinate is delivered', async () => {
  const { map, hit, rollback } = await prepare();
  map.editing.cancel();
  await expect(map.editing.finish()).resolves.toEqual({ changed: false });
  expect(rollback).not.toHaveBeenCalled();
  expect(map.features.snapshot(hit.feature)).toEqual(hit.snapshot);
  await map.editing.beginVertex(hit);
  map.editing.preview([100, 29]);
  vi.advanceTimersToNextFrame();
  map.editing.preview([100, 28]);
  await expect(map.editing.finish()).resolves.toMatchObject({ changed: true });
  expect(map.features.bounds(hit.feature)?.[1]).toBeCloseTo(28);
  await map.undoAsync();
  expect(map.features.bounds(hit.feature)?.[1]).toBeCloseTo(31);
});

it('discards invalid XY before opening a transaction', async () => {
  const { map, hit, rollback } = await prepare();
  vi.advanceTimersToNextFrame();
  const invalid: [number, number] = [100, 30];
  invalid.push(29);
  map.editing.preview(invalid);
  await expect(map.editing.finish()).rejects.toThrow('Expected finite XY');
  expect(rollback).not.toHaveBeenCalled();
  expect(map.features.snapshot(hit.feature)).toEqual(hit.snapshot);
  expect(map.canUndo()).toBe(false);
});

it('converts the last approved drag coordinate from display to native CRS once at release', async () => {
  const { map, begin } = await prepare();
  await map.setDisplayCRS('EPSG:3857');
  const start: [number, number] = [11131949.079327358, 3632749.143384426];
  map.jumpTo({ center: start, scale: 0.001 });
  vi.advanceTimersToNextFrame();
  const hit = map.editing.nearestVertex(map.project(...start))!;
  await map.editing.beginVertex(hit);
  map.editing.preview([start[0], 3400000]);
  vi.advanceTimersToNextFrame();
  expect(begin).not.toHaveBeenCalled();
  map.editing.preview([start[0], 3503549.8435043753]);
  await expect(map.editing.finish()).resolves.toMatchObject({ changed: true });
  expect(map.features.bounds(hit.feature)?.[1]).toBeCloseTo(30, 5);
});

it('drops a preview without starting a transaction on editing unload', async () => {
  const { map, session, begin, rollback } = await prepare();
  map.editing.preview([100, 29]);
  vi.advanceTimersToNextFrame();
  expect(begin).not.toHaveBeenCalled();
  await session.dispose();
  expect(rollback).not.toHaveBeenCalled();
  expect(map.canUndo()).toBe(false);
});

it('publishes all endpoint owners together without exposing draft coordinates', async () => {
  const { map } = await prepare();
  await map.addSources(
    ['B', 'C', 'D'].map((id, i) =>
      line(
        id,
        [
          [100, 31],
          [99, 30 + i],
        ],
        id,
      ),
    ),
  );
  vi.advanceTimersToNextFrame();
  await map.history.clear();
  const hit = map.editing.nearestVertex(map.project(100, 31))!;
  await map.editing.beginVertex(hit);
  map.editing.preview([100, 28]);
  vi.advanceTimersToNextFrame();
  vi.advanceTimersToNextFrame();
  const refs = [
    ['road', 'A'],
    ['B', 'B'],
    ['C', 'C'],
    ['D', 'D'],
  ].map(([sourceId, featureId]) => ({
    sourceId,
    dataLayerId: map.getSource(sourceId)!.getLayers()[0].id,
    featureId,
  }));
  const before = refs.map((ref) => map.features.bounds(ref));
  expect(before.map((box) => box?.[1])).toEqual([31, 30, 31, 31]);
  const outcome = await map.editing.finish();
  if (!outcome.changed || typeof outcome.result.impact.features === 'string')
    throw new Error('Expected exact move owners');
  expect(outcome.result.impact.features).toHaveLength(4);
  expect(outcome.result.impact.features).toEqual(expect.arrayContaining(refs));
  expect(refs.map((ref) => map.features.bounds(ref)?.[1])).toEqual([28, 28, 28, 28]);
  await map.undoAsync();
  expect(refs.map((ref) => map.features.bounds(ref))).toEqual(before);
});

it('checks newly joined read-only owners on release after a stationary preview', async () => {
  const { map } = await prepare();
  await map.addSources([
    {
      ...line(
        'locked',
        [
          [100, 30],
          [100, 28],
        ],
        'B',
      ),
      readOnly: true,
    },
  ]);
  vi.advanceTimersToNextFrame();
  await map.history.clear();
  const hit = map.editing.nearestVertex(map.project(100, 31))!;
  await map.editing.beginVertex(hit);
  map.editing.preview([100, 30]);
  vi.advanceTimersToNextFrame();
  vi.advanceTimersToNextFrame();
  expect(map.editing.previewing).toBe(true);
  await expect(map.editing.finish()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(map.features.snapshot(hit.feature)).toEqual(hit.snapshot);
  expect(map.canUndo()).toBe(false);
});

it('discards a complete private publication after authorization is declined', async () => {
  const { map, hit } = await prepare(({ operation }) => operation !== 'mutation.apply');
  vi.advanceTimersToNextFrame();
  await expect(map.editing.finish()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(map.features.snapshot(hit.feature)).toEqual(hit.snapshot);
  expect(map.canUndo()).toBe(false);
  expect(map.editing.previewing).toBe(false);
});

it('keeps unstaged sources removable and discards a superseded preview', async () => {
  const { map, rollback } = await prepare();
  vi.advanceTimersToNextFrame();
  map.removeLayer('road');
  await map.removeSource('road');
  expect(rollback).not.toHaveBeenCalled();
  await expect(map.editing.finish()).resolves.toEqual({ changed: false });
});

it('releases an abandoned move and avoids opening a transaction on an unchanged finish', async () => {
  const { map, hit, begin, rollback } = await prepare();
  await map.editing.beginVertex(hit);
  expect(rollback).not.toHaveBeenCalled();
  map.editing.preview([100, 29]);
  vi.advanceTimersToNextFrame();
  map.editing.preview(hit.coordinate);
  await expect(map.editing.finish()).resolves.toEqual({ changed: false });
  expect(begin).not.toHaveBeenCalled();
  expect(rollback).not.toHaveBeenCalled();
  expect(map.canUndo()).toBe(false);
});

it.each(['point', 'detach'] as const)(
  'cancels a %s release while its publication is awaiting edit permission',
  async (mode) => {
    const gate = Promise.withResolvers<boolean>();
    const waiting = Promise.withResolvers<void>();
    const { map, hit } = await prepare(({ operation }) => {
      if (operation !== 'mutation.apply') return true;
      waiting.resolve();
      return gate.promise;
    }, 5);
    map.editing.cancel();
    if (mode === 'point') {
      await map.addSource(
        'pin',
        { type: 'vector', data: { type: 'Point', coordinates: [100, 31] } },
        { target: 'new' },
      );
      map.addLayer({ id: 'pin', source: 'pin', type: 'circle' });
      map.editing.setTarget({
        sourceId: 'pin',
        dataLayerId: map.getSource('pin')!.getLayers()[0].id,
      });
      vi.advanceTimersToNextFrame();
    }
    await map.history.clear();
    const chosen = mode === 'point' ? map.editing.nearestVertex(map.project(100, 31))! : hit;
    await map.editing.beginVertex(chosen, { detach: mode === 'detach' });
    map.editing.preview([100, 28]);
    const result = map.editing.finish();
    await waiting.promise;
    map.editing.cancel();
    gate.resolve(true);
    await expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(map.features.snapshot(chosen.feature)).toEqual(chosen.snapshot);
    expect(map.canUndo()).toBe(false);
  },
);

it('publishes once despite continued frames and a repeated finish during authorization', async () => {
  const grant = Promise.withResolvers<boolean>();
  const pending = Promise.withResolvers<void>();
  const { map, begin } = await prepare(({ operation }) => {
    if (operation !== 'mutation.apply') return true;
    pending.resolve();
    return grant.promise;
  });
  const committed = vi.fn();
  map.on('commit', committed);
  vi.advanceTimersToNextFrame();
  const outcome = map.editing.finish();
  await pending.promise;
  map.editing.preview([100, 29]);
  vi.advanceTimersToNextFrame();
  await expect(map.editing.finish()).resolves.toEqual({ changed: false });
  expect(begin).toHaveBeenCalledOnce();
  grant.resolve(true);
  await expect(outcome).resolves.toMatchObject({ changed: true });
  expect(committed).toHaveBeenCalledOnce();
  expect(map.canUndo()).toBe(true);
});

it.each([
  ['cancel', 'CANCELLED'],
  ['revoke', 'ACCESS_DENIED'],
])('interrupts a prepared commit without a policy hook on %s', async (action, code) => {
  const { map, workspace, hit } = await prepare();
  vi.advanceTimersToNextFrame();
  const outcome = map.editing.finish();
  const rejected = expect(outcome).rejects.toMatchObject({ code });
  await Promise.resolve();
  if (action === 'cancel') map.editing.cancel();
  else await workspace.invalidateAccess();
  await rejected;
  expect(map.features.snapshot(hit.feature)).toEqual(hit.snapshot);
  expect(map.canUndo()).toBe(false);
});

it.each([
  ['cancel', 'CANCELLED'],
  ['revoke', 'ACCESS_DENIED'],
])('prevents late publication during commit authorization after %s', async (action, code) => {
  const grant = Promise.withResolvers<boolean>();
  const pending = Promise.withResolvers<void>();
  const { map, workspace, hit } = await prepare(({ operation }) => {
    if (operation !== 'mutation.apply') return true;
    pending.resolve();
    return grant.promise;
  });
  vi.advanceTimersToNextFrame();
  const outcome = map.editing.finish();
  const rejected = expect(outcome).rejects.toMatchObject({ code });
  await pending.promise;
  if (action === 'cancel') map.editing.cancel();
  else await workspace.invalidateAccess();
  await rejected;
  grant.resolve(true);
  expect(map.features.snapshot(hit.feature)).toEqual(hit.snapshot);
  expect(map.canUndo()).toBe(false);
});

it('measures the private vertex inverse once before publication and retains it only on release', async () => {
  const { map, hit } = await prepare();
  const measure = vi.spyOn(historyBytes, 'inverseBytes');
  const retain = vi.spyOn(Catalog.prototype, 'retainHistory');
  onTestFinished(() => {
    measure.mockRestore();
    retain.mockRestore();
  });
  vi.advanceTimersToNextFrame();
  expect(measure).not.toHaveBeenCalled();
  expect(retain).not.toHaveBeenCalled();
  expect(map.canUndo()).toBe(false);
  await map.editing.finish();
  expect(measure).toHaveBeenCalledOnce();
  expect(retain).toHaveBeenCalledOnce();
  await map.undoAsync();
  expect(map.features.bounds(hit.feature)?.[1]).toBeCloseTo(31);
  await map.redoAsync();
  expect(map.features.bounds(hit.feature)?.[1]).toBeCloseTo(30);
});

it('invalidates a draft on an unreadable sibling revision without publishing that source', async () => {
  const { workspace, map, hit } = await prepare(
    ({ instanceId, sourceIds }) => instanceId !== 'drag-owner' || !sourceIds?.includes('hidden'),
    10,
  );
  map.editing.cancel();
  const peer = await mount({ workspace }, true);
  await peer.addSource(
    'hidden',
    line(
      'hidden',
      [
        [88, 20],
        [89, 21],
      ],
      'H',
    ),
    {
      target: { source: 'road' },
    },
  );
  const hidden = {
    sourceId: 'hidden',
    dataLayerId: peer.getSource('hidden')!.getLayers()[0].id,
    featureId: 'H',
  };
  vi.advanceTimersToNextFrame();
  const idle = vi.fn();
  vi.stubGlobal('requestIdleCallback', (fn: IdleRequestCallback) => {
    idle.mockImplementation(fn);
    return 1;
  });
  vi.stubGlobal('cancelIdleCallback', () => idle.mockReset());
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const discard = vi.fn();
  const warm = vi
    .spyOn(workspace.ctx.workspaceData.catalog.memory, 'warm')
    .mockReturnValue(discard);
  onTestFinished(() => {
    warm.mockRestore();
  });
  map.editing.setTarget({ sourceId: 'road', dataLayerId: hit.feature.dataLayerId });
  idle({ didTimeout: false, timeRemaining: () => 10 });
  expect(warm).toHaveBeenCalledOnce();
  const current = map.editing.nearestVertex(map.project(100, 31))!;
  expect(peer.features.snapshot(hidden).datasetId).toBe(hit.snapshot.datasetId);
  expect(map.getSource('hidden')).toBeUndefined();
  const commits = vi.fn();
  map.on('commit', commits);
  await map.editing.beginVertex(current);
  map.editing.preview([100, 28]);
  await peer.attributes.update(hidden, { name: 'unreadable' });
  expect(map.editing.previewing).toBe(false);
  expect(discard).toHaveBeenCalledOnce();
  expect(commits).not.toHaveBeenCalled();
  await expect(map.editing.finish()).resolves.toEqual({ changed: false });
});

it.each(['cancel', 'retarget', 'unload'] as const)(
  'cancels an advanced write during authorization on %s',
  async (action) => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<boolean>();
    const { map, workspace, session, hit } = await prepare(({ operation }) => {
      if (operation !== 'mutation.apply') return true;
      entered.resolve();
      return gate.promise;
    }, 5);
    map.editing.cancel();
    const target = { sourceId: 'road', dataLayerId: hit.feature.dataLayerId };
    map.editing.setTarget(target);
    const commits = vi.fn();
    workspace.on('commit', commits);
    const result = map.editing.advanced({
      type: 'splitSelected',
      target,
      featureIds: ['A'],
      cutter: { type: 'point', coordinates: [100.4, 31] },
    });
    await entered.promise;
    if (action === 'cancel') map.editing.cancel();
    if (action === 'retarget') map.editing.setTarget(undefined);
    if (action === 'unload') await session.dispose();
    gate.resolve(true);
    await expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(commits).not.toHaveBeenCalled();
    expect(workspace.features.snapshot(hit.feature)).toEqual(hit.snapshot);
    expect(workspace.history.canUndo()).toBe(false);
  },
);

it.each(['solid', 'dash', 'arrow-dot'] as const)(
  'reuses a closed fill and %s stroke on 200 frames of a 4096 vertex ring',
  async (pattern) => {
    let segments = 0;
    vi.stubGlobal(
      'Path2D',
      class {
        moveTo() {}
        lineTo() {
          segments++;
        }
        rect() {}
        closePath() {}
      },
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const map = await mount({ crs: CRS }, true);
    const n = 4096;
    const ring = Array.from({ length: n }, (_, i) => [
      100 + Math.cos((i * 2 * Math.PI) / n),
      31 + Math.sin((i * 2 * Math.PI) / n),
    ]);
    ring.push(ring[0]);
    await map.addSource('lot', { type: 'vector', data: { type: 'Polygon', coordinates: [ring] } });
    map.addLayer({
      id: 'lot',
      type: 'fill',
      source: 'lot',
      paint: {
        'fill-color': '#ff0000',
        'line-color': '#111111',
        ...(pattern === 'dash'
          ? { 'line-dasharray': [5, 3] }
          : pattern === 'arrow-dot'
            ? { 'line-dashstyle': pattern }
            : {}),
      },
    });
    canvasInput(map);
    map.jumpTo({ center: [100, 31], scale: 80 });
    vi.advanceTimersToNextFrame();
    map.tools.activate('vertex');
    const hit = map.editing.nearestVertex(map.project(101, 31))!;
    await map.editing.beginVertex(hit);
    const errors = vi.fn();
    map.on('error', errors);
    map.editing.preview([101.01, 31]);
    vi.advanceTimersToNextFrame();
    const start = segments;
    const lineTo = vi.mocked(map.getContainer().querySelector('canvas')!.getContext('2d')!.lineTo);
    lineTo.mockClear();
    for (let i = 0; i < 200; i++) {
      map.editing.preview([101.012 + i * 0.0001, 31]);
      vi.advanceTimersToNextFrame();
    }
    expect(errors).not.toHaveBeenCalled();
    expect(lineTo.mock.calls.length).toBeLessThan(200 * 8);
    expect(start).toBeGreaterThanOrEqual(n);
    expect(segments - start).toBeGreaterThanOrEqual(400);
    expect(segments - start).toBeLessThanOrEqual(200 * (pattern === 'arrow-dot' ? 48 : 8));
    map.editing.cancel();
    expect(map.features.snapshot(hit.feature)).toEqual(hit.snapshot);
  },
);

it('retains the fixed line path during 200 actual overlay repaints of a 66k vertex line', async () => {
  let segments = 0;
  vi.stubGlobal(
    'Path2D',
    class {
      moveTo() {}
      lineTo() {
        segments++;
      }
      rect() {}
    },
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const { map, hit } = await prepare();
  const baseline = segments;
  expect(baseline).toBe(65999);
  for (let step = 0; step < 200; step++) {
    map.editing.preview([100, 30 + step / 1000]);
    vi.advanceTimersToNextFrame();
  }
  expect(segments - baseline).toBe(200);
  map.editing.cancel();
  expect(map.features.snapshot(hit.feature)).toEqual(hit.snapshot);
  expect(map.canUndo()).toBe(false);
});
