// @vitest-environment jsdom
import { onTestFinished, expect, it, vi } from 'vitest';
import {
  createWorkspace,
  CRSDefinitions,
  type WorkspaceSnapshot,
  type MapSnapshot,
} from '../../../src';
import {
  archivePlugin,
  snapshotPlugin,
  mapSnapshotPlugin,
  MemoryAssetStore,
} from '../../../src/runtime/plugins/persistence';
import { editorPreset } from '../../../src/runtime/presets/editor';
import { layer, layerIds, locations, point, mount, nextFrame, hits } from './display-host';

const projects = [archivePlugin, snapshotPlugin];
function workspaceWith(assets: MemoryAssetStore) {
  return createWorkspace({ preset: editorPreset, plugins: projects, assets });
}
async function project() {
  const assets = new MemoryAssetStore();
  const workspace = await workspaceWith(assets);
  try {
    const { ref, target } = await locations(workspace);
    await workspace.addSource('native', {
      type: 'vector',
      crs: CRSDefinitions.WGS84,
      data: point(8, 12),
    });
    const map = await mount({ workspace, plugins: [mapSnapshotPlugin] }, true);
    try {
      map
        .addLayer(layer())
        .addLayer({ ...layer('second'), filter: ['==', ['get', 'population'], 15] });
      map.jumpTo({ center: [0, 0], scale: 10 });
      map.selection.set([ref('b')]);
      const scene = await map.snapshot.capture();
      const state = await workspace.snapshot.capture();
      return { scene, state, assets, ref, target };
    } finally {
      await map.dispose();
    }
  } finally {
    await workspace.dispose();
  }
}

function roundTrip<T>(data: T): T {
  return JSON.parse(JSON.stringify(data));
}
async function empty(store: MemoryAssetStore) {
  const workspace = await workspaceWith(store);
  onTestFinished(async () => {
    await workspace.dispose();
  });
  return workspace;
}
it('preserves typed field defaults and sparse attributes across a portable snapshot and insertion', async () => {
  const store = new MemoryAssetStore();
  const source = await empty(store);
  const { target, ref } = await locations(source);
  const samples = new Array<unknown>(3);
  samples[1] = undefined;
  samples[2] = null;
  const defaults = {
    when: new Date('2020-01-01T00:00:00Z'),
    blob: Uint8Array.of(2, 3),
    code: 9007199254740994n,
    note: { samples, tag: ['date', 'raw'], offset: -0 },
  };
  const fields = [
    { name: 'when', type: 'timestamp', defaultValue: defaults.when },
    { name: 'blob', type: 'binary', defaultValue: defaults.blob },
    { name: 'code', type: 'int64', defaultValue: defaults.code },
    { name: 'note', type: 'json', defaultValue: defaults.note },
  ] as const;
  await source.mutation.apply({
    base: [source.mutation.snapshot(target)],
    changes: fields.map((field) => ({ type: 'field.add', target, field })),
  });
  const archive = roundTrip(await source.snapshot.capture());
  await source.dispose();
  const restored = await empty(store);
  await restored.snapshot.restore(archive);
  expect(restored.features.describe(target).fields.slice(-4)).toStrictEqual(
    structuredClone(fields),
  );
  const record = restored.getProperties(ref('a'))!;
  expect(record).toStrictEqual(structuredClone({ name: 'left', population: 8, ...defaults }));
  await restored.mutation.apply({
    base: [restored.mutation.snapshot(target)],
    changes: [
      {
        type: 'feature.insert',
        target,
        geometry: point(5, 7),
        properties: { name: 'new', population: 5 },
      },
    ],
  });
  const featureId = restored.features.ids(target).items.at(-1)!;
  expect(restored.getProperties({ ...target, featureId })).toStrictEqual(
    structuredClone({ name: 'new', population: 5, ...defaults }),
  );
});

function blockAssets(store: MemoryAssetStore) {
  const entered = Promise.withResolvers<void>(),
    gate = Promise.withResolvers<void>();
  const read = store.read.bind(store);
  vi.spyOn(store, 'read').mockImplementationOnce(async (key) => {
    entered.resolve();
    await gate.promise;
    return read(key);
  });
  return { entered: entered.promise, release: () => gate.resolve() };
}

it('restores native identities, layers and a camera into different owners without serializing selection or interaction history', async () => {
  const { assets, state, scene, ref, target } = await project();
  const w = await empty(assets);
  const emptyView = await mount({ workspace: w, plugins: [mapSnapshotPlugin] });
  const emptyState = await emptyView.snapshot.capture();
  await expect(emptyView.snapshot.restore(scene)).rejects.toThrow();
  expect(await emptyView.snapshot.capture()).toEqual(emptyState);
  await expect(w.snapshot.restore(state)).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  await emptyView.dispose();
  const snapshots: unknown[][] = [];
  const published = vi.fn(() => {
    snapshots.push([w.getSources().map((source) => source.id), w.features.ids(target).items]);
  });
  w.on('commit', published);
  expect(state.sources.map((record) => record.id)).toEqual(['cities', 'native']);
  expect(state).not.toHaveProperty('layers');
  expect(scene).not.toHaveProperty('datasets');
  await w.snapshot.restore(roundTrip(state));
  expect(published).toHaveBeenCalledOnce();
  expect(snapshots).toEqual([
    [
      ['cities', 'native'],
      ['a', 'b', 'c'],
    ],
  ]);
  const reader = await mount({ workspace: w, plugins: [mapSnapshotPlugin] });
  const editor = await mount({ workspace: w, plugins: [mapSnapshotPlugin] }, true);
  const initial = await reader.snapshot.capture();
  expect(layerIds(editor)).toEqual([]);
  await editor.snapshot.restore(roundTrip(scene));
  expect(await editor.snapshot.capture()).toEqual(scene);
  expect(await reader.snapshot.capture()).toEqual(initial);
  expect(editor.selection.getAll()).toEqual([]);
  expect(editor.canUndo()).toBe(false);
  await nextFrame(editor);
  expect(hits(editor, 12, 0).map((item) => item.id)).toEqual(['second', 'dots']);
  const title = editor.getProperties(ref('a'));
  expect(title).toEqual({ name: 'left', population: 8 });
  await editor.attributes.update(ref('a'), { name: 'renamed' });
  expect(reader.getProperties(ref('a')).name).toBe('renamed');
  expect(editor.canUndo()).toBe(true);
  await editor.undoAsync();
  expect(reader.getProperties(ref('a')).name).toBe('left');
});

it.each([
  'duplicate',
  'invalid-version',
  'missing-input',
  'corrupt-asset',
  'invalid-crs',
  'duplicate-layer',
  'bad-size',
  'unresolved-default',
] as const)('rejects %s before publishing sources, histories or a view', async (fault) => {
  const { assets, state } = await project();
  const w = await empty(assets);
  const notifications = vi.fn();
  w.on('commit', notifications);
  const [source] = state.sources;
  const [dataset] = state.datasets;
  if (dataset.kind !== 'vector') throw Error('vector test fixture');
  const [native] = dataset.layers;
  const broken = {
    duplicate: { ...state, sources: [source, ...state.sources] },
    'invalid-version': { ...state, version: 99 },
    'missing-input': { ...state, sources: [] },
    'corrupt-asset': {
      ...state,
      datasets: [
        {
          ...dataset,
          layers: [{ ...native, featureIds: { ...native.featureIds, format: 'rows.v1' } }],
        },
      ],
    },
    'invalid-crs': { ...state, crs: { type: 'epsg', coordinateSystem: 'EPSG:unknown' } },
    'duplicate-layer': {
      ...state,
      datasets: [{ ...dataset, layers: [native, ...dataset.layers] }],
    },
    'bad-size': {
      ...state,
      datasets: [
        {
          ...dataset,
          layers: [{ ...native, featureIds: { ...native.featureIds, byteLength: 0 } }],
        },
      ],
    },
    'unresolved-default': { ...state, defaultDatasets: { main: 'missing' } },
  }[fault];
  await expect(w.snapshot.restore(broken as WorkspaceSnapshot)).rejects.toThrow();
  expect(notifications).not.toHaveBeenCalled();
  expect(w.getSources()).toEqual([]);
  expect(w.history.canUndo()).toBe(false);
  await w.snapshot.restore(state);
  expect(w.getSource('cities')?.getLayers()[0].featureCount).toBe(3);
  expect(notifications).toHaveBeenCalledOnce();
});

it.each(['edit', 'dispose', 'revoke', 'cancel', 'fresh-generation'] as const)(
  'rejects a pending restore invalidated by %s while the native assets are loading',
  async (operation) => {
    const { assets, state } = await project();
    const w = await empty(assets);
    const { entered, release } = blockAssets(assets);
    const signal = { aborted: false, onAbort: () => () => {} };
    const status = w.snapshot.restore(state, { signal }).then(
      () => true,
      (error: unknown) => error,
    );
    await entered;
    let stopping: Promise<void> | undefined;
    if (operation === 'dispose') stopping = w.dispose();
    if (operation === 'cancel') signal.aborted = true;
    if (operation === 'revoke') {
      const handle = w.use(() => {});
      await handle.ready;
      await w.invalidateAccess();
      await handle.dispose();
    }
    if (operation === 'edit' || operation === 'fresh-generation')
      await w.addSource('live', { type: 'vector', data: point(3, 4) });
    if (operation === 'fresh-generation') {
      await w.history.clear();
      await w.removeSource('live');
    }
    release();
    const outcome = await status;
    expect(outcome).not.toBe(true);
    if (stopping) {
      await stopping;
      return;
    }
    expect(w.getSources().map((entry) => entry.id)).toEqual(operation === 'edit' ? ['live'] : []);
    if (operation === 'edit') expect(w.getSource('live')?.getBounds()).toEqual([3, 4, 3, 4]);
  },
);

it('records a single coherent publication without losing an edit queued by the first observer', async () => {
  const { assets, state, ref } = await project();
  const w = await empty(assets);
  let pending: Promise<unknown> | undefined;
  const seen = vi.fn();
  w.once('commit', () => {
    expect(w.getSource('cities')).toBeDefined();
    expect(w.getSource('native')).toBeDefined();
    pending = w.attributes.update(ref('a'), { population: 23 });
  });
  w.on('commit', seen);
  await w.snapshot.restore(state);
  expect(pending).toBeDefined();
  await pending;
  expect(w.sources.getProperties(ref('a'))).toMatchObject({ population: 23 });
  expect(seen).toHaveBeenCalledTimes(2);
  await w.history.undoAsync();
  expect(w.sources.getProperties(ref('a'))).toMatchObject({ population: 8 });
});

it('rejects import over an occupied workspace while preserving undo, active selection, styling and camera', async () => {
  const { assets, state } = await project();
  const workspace = await empty(assets);
  const { ref } = await locations(workspace, 'live');
  const view = await mount({ workspace, plugins: [mapSnapshotPlugin] }, true);
  view.addLayer(layer('existing', 'live'));
  view.selection.set([ref('b')]);
  await view.attributes.update(ref('a'), { population: 27 });
  const before = await view.snapshot.capture();
  const stamp = workspace.sources.getVersion('live');
  await expect(workspace.snapshot.restore(state)).rejects.toMatchObject({
    code: 'RESOURCE_IN_USE',
  });
  expect(workspace.sources.isCurrent(stamp)).toBe(true);
  expect(view.selection.getAll()).toEqual([ref('b')]);
  expect(view.getProperties(ref('a')).population).toEqual(27);
  expect(await view.snapshot.capture()).toEqual(before);
  await view.undoAsync();
  expect(view.getProperties(ref('a')).population).toEqual(8);
  await view.redoAsync();
  expect(view.getProperties(ref('a')).population).toEqual(27);
});

it.each([
  'version',
  'view',
  'duplicate',
  'missing',
  'foreign',
  'zero-scale',
  'projection',
  'unresolved-layer',
] as const)(
  'rejects %s before changing map state or touching sibling selection',
  async (reason) => {
    const map = await mount({ plugins: [mapSnapshotPlugin] }, true);
    const { ref } = await locations(map);
    map.addLayer(layer()).jumpTo({ center: [10, 2], scale: 2 });
    map.selection.set([ref('a')]);
    const previous = await map.snapshot.capture();
    const display = layer('fresh');
    const invalid = {
      version: { ...previous, version: 3 },
      view: { ...previous, camera: { center: [0, 1, 2], scale: 1 } },
      duplicate: { ...previous, layers: [display, display] },
      missing: { ...previous, layers: [{ ...display, source: 'absent' }] },
      foreign: { ...previous, sources: [{ id: 'injected' }] },
      'zero-scale': { ...previous, camera: { center: [1, 1], scale: 0 } },
      projection: { ...previous, crs: { type: 'epsg', coordinateSystem: 'EPSG:unavailable' } },
      'unresolved-layer': { ...previous, layers: [{ ...display, 'source-layer': 'missing' }] },
    }[reason];
    await expect(map.snapshot.restore(invalid as MapSnapshot)).rejects.toThrow();
    expect(await map.snapshot.capture()).toEqual(previous);
    expect(map.selection.getAll()).toEqual([ref('a')]);
  },
);

it.each(['abort', 'uninstall', 'pan', 'remove-layer', 'edit'] as const)(
  'cancels staged reprojection after %s without restoring stale visible layers',
  async (action) => {
    const map = await mount({}, true);
    const { ref } = await locations(map);
    const plugin = map.use(mapSnapshotPlugin);
    await plugin.ready;
    map.addLayer(layer());
    const scene = await map.snapshot.capture();
    const projected = {
      ...scene,
      crs: { type: 'epsg', coordinateSystem: 'EPSG:3857' },
      layers: [layer('replacement')],
    } as const;
    const signal = { aborted: false, onAbort: () => () => {} };
    const pending = map.snapshot.restore(projected, { signal }).then(
      () => true,
      (error: unknown) => error,
    );
    if (action === 'abort') signal.aborted = true;
    if (action === 'uninstall') {
      await plugin.dispose();
      await map.use(mapSnapshotPlugin).ready;
    }
    if (action === 'pan') map.jumpTo({ center: [23, 8], scale: 2 });
    if (action === 'remove-layer') map.removeLayer('dots');
    if (action === 'edit') await map.attributes.update(ref('b'), { population: 120 });
    const result = await pending;
    expect(result).not.toBe(true);
    expect(map.getDisplayCRS().coordinateSystem).toBe('EPSG:4326');
    expect(layerIds(map)).toEqual(action === 'remove-layer' ? [] : ['dots']);
    if (action === 'pan') expect(map.getCenter()).toEqual([23, 8]);
    if (action === 'edit') expect(map.getProperties(ref('b')).population).toBe(120);
    await map.snapshot.restore(projected);
    expect(layerIds(map)).toEqual(['replacement']);
    expect(map.getDisplayCRS().coordinateSystem).toBe('EPSG:3857');
  },
);
