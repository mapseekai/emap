import { AccessPolicy } from '../../../src/engine/workspace/access';
import { Catalog } from '../../../src/engine/workspace/catalog';
import { createWorkspacePersistence } from '../../../src/engine/snapshots/catalog';
import { expect, it, vi } from 'vitest';
import { createArcCollection } from '../../../src/domain/data/arcs';
import { createDataTable } from '../../../src/domain/data/table';
import type {
  WorkspaceEvents,
  WorkspaceServices,
  EmapEvents,
  EmapServices,
} from '../../../src/runtime/contracts';
import { createScope } from '../../../src/runtime/composition/scope';
import { snapshotPlugin } from '../../../src/runtime/plugins/persistence/workspace';
import { mapSnapshotPlugin } from '../../../src/runtime/plugins/persistence/map';
import { MemoryAssetStore } from '../../../src/engine/snapshots/assets';
import {
  createWorkspaceSnapshotService,
  type WorkspaceArchive,
  type WorkspacePersistence,
} from '../../../src/engine/snapshots/workspace';
import { createMapSnapshotService, type MapPersistence } from '../../../src/engine/snapshots/map';

function catalog(): WorkspaceArchive {
  const layer = {
    name: 'roads',
    layout: 'XY',
    geometry_type: 'polyline',
    featureIds: [42],
    data: createDataTable([
      { full: 9007199254740993n, day: new Date(0), tag: new Uint8Array([9]) },
    ]),
    shapes: {
      featureOffsets: Uint32Array.of(0, 1),
      partOffsets: Uint32Array.of(0, 1),
      arcIds: Int32Array.of(-1),
    },
  } as const;
  return {
    crs: { type: 'epsg', coordinateSystem: 'EPSG:4326' },
    defaultDatasets: { 'EPSG:4326': 'shared' },
    sources: [
      { id: 'A', type: 'vector', name: 'start', config: {}, pendingWriteBack: true },
      { id: 'B', type: 'vector', name: 'end', config: { readOnly: true } },
      { id: 'C', type: 'table', name: 'table', config: {} },
    ],
    highWaterMarks: { a: 84 },
    datasets: [
      {
        kind: 'vector',
        id: 'shared',
        name: 'Host dataset',
        info: { crs: { type: 'epsg', coordinateSystem: 'EPSG:4326' } },
        layers: [
          { ...layer, id: 'a', sourceId: 'A' },
          { ...layer, id: 'b', sourceId: 'B' },
          {
            id: 'c',
            sourceId: 'C',
            name: 'empty',
            layout: 'XY',
            geometry_type: 'table',
            shapes: null,
            featureIds: [],
            fields: [{ name: 'serial', type: 'string' }],
            data: createDataTable([]),
          },
        ],
        arcs: createArcCollection(Uint32Array.of(2), Float64Array.of(0, 1), Float64Array.of(0, 1)),
      },
    ],
  };
}

function persistence(input = catalog()): WorkspacePersistence {
  return {
    read() {
      return { value: input, release: vi.fn() };
    },
    assets: new MemoryAssetStore(),
    restore: vi.fn(async () => {}),
  };
}

it('keeps renamed datasets and reports deterministic names for missing v1 names only', async () => {
  const report = vi.fn();
  const host = { ...persistence(), report };
  const snapshots = createWorkspaceSnapshotService(host);
  const captured = await snapshots.capture();
  const [dataset] = captured.datasets;
  if (dataset.kind !== 'vector') throw new Error('Expected vector dataset');
  const name = '当前路网 · 2027';
  const renamed = { ...captured, datasets: [{ ...dataset, name }] };
  await snapshots.restore(renamed);
  const restored = vi.mocked(host.restore).mock.calls[0][0];
  const saved = await createWorkspaceSnapshotService(persistence(restored)).capture();
  expect(saved.datasets[0]).toMatchObject({ id: dataset.id, name });
  await snapshots.restore({ ...renamed, version: 1 });
  expect(vi.mocked(host.restore).mock.calls[1][0].datasets[0].name).toBe(name);
  expect(report).not.toHaveBeenCalled();

  const unnamed = { ...dataset };
  Reflect.deleteProperty(unnamed, 'name');
  const legacy = { ...captured, version: 1 as const, datasets: [unnamed] };
  await snapshots.restore(legacy);
  await snapshots.restore(legacy);
  expect(unnamed).not.toHaveProperty('name');
  expect(
    vi
      .mocked(host.restore)
      .mock.calls.slice(2)
      .map(([value]) => value.datasets[0].name),
  ).toEqual([dataset.id, dataset.id]);
  expect(report).toHaveBeenCalledTimes(2);
  expect(report).toHaveBeenCalledWith(expect.stringContaining(dataset.id));
  await expect(snapshots.restore({ ...captured, datasets: [unnamed] })).rejects.toThrow();
  expect(host.restore).toHaveBeenCalledTimes(4);
});

it('writes one shared topology and round trips directed references, exact values, empty schemas and allocator state', async () => {
  const archive = catalog();
  const host = persistence(archive);
  const snapshot = createWorkspaceSnapshotService(host);
  const plan = await snapshot.capture();
  expect(plan.datasets).toHaveLength(1);
  expect(JSON.stringify(plan).match(/arcs.v1/g)).toHaveLength(1);
  await snapshot.restore(JSON.parse(JSON.stringify(plan)));
  const restored: WorkspaceArchive = vi.mocked(host.restore).mock.calls[0][0];
  const dataset = restored.datasets[0];
  expect(dataset.name).toBe('Host dataset');
  expect(dataset.layers[0].shapes).toEqual(archive.datasets[0].layers[0].shapes);
  expect(dataset.layers[1].data?.getRecords()).toEqual(
    archive.datasets[0].layers[1].data?.getRecords(),
  );
  expect(dataset.layers[2].fields).toEqual([{ name: 'serial', type: 'string' }]);
  expect(restored.highWaterMarks?.a).toEqual(84);
  expect(restored.defaultDatasets).toEqual(archive.defaultDatasets);
  expect(restored.sources[0].pendingWriteBack).toBe(true);
});

it('rejects invalid defaults, resource paths and truncated buffers before a single host mutation', async () => {
  const host = persistence();
  const api = createWorkspaceSnapshotService(host);
  const plan = await api.capture();
  await expect(api.restore({ ...plan, defaultDatasets: { stale: 'gone' } })).rejects.toThrow();
  const dataset = plan.datasets[0];
  if (dataset.kind !== 'vector' || dataset.arcs?.kind !== 'asset') throw new Error('Expected arcs');
  const broken = { ...dataset, arcs: { ...dataset.arcs, path: '../unrelated.bin' } };
  await expect(api.restore({ ...plan, datasets: [broken] })).rejects.toThrow();
  const read = host.assets.read.bind(host.assets);
  vi.spyOn(host.assets, 'read').mockImplementation(async (path) => {
    const result = await read(path);
    if (dataset.arcs?.kind === 'asset' && path === dataset.arcs.path)
      new DataView(result.buffer).setUint32(8, 1, true);
    return result;
  });
  await expect(api.restore(plan)).rejects.toThrow();
  expect(host.restore).not.toHaveBeenCalled();
});

it('rolls back a failed store write and releases the catalog pin exactly once', async () => {
  const host = persistence();
  const lease = host.read();
  vi.spyOn(host, 'read').mockReturnValue(lease);
  const transaction = await host.assets.begin();
  vi.spyOn(host.assets, 'begin').mockResolvedValue(transaction);
  vi.spyOn(transaction, 'write').mockRejectedValueOnce(new Error('quota'));
  const rollback = vi.spyOn(transaction, 'rollback');
  await expect(createWorkspaceSnapshotService(host).capture()).rejects.toThrow('quota');
  expect(rollback).toHaveBeenCalledOnce();
  expect(lease.release).toHaveBeenCalledOnce();
});

it('keeps map and workspace installations independent with the same public key', async () => {
  const workspace = createScope<WorkspaceServices, WorkspaceEvents>({
    kind: 'workspace',
    plugins: [
      snapshotPlugin,
      (ctx) => {
        ctx.provide('workspacePersistence', persistence());
      },
    ],
  });
  const display: MapPersistence = {
    read: () => ({
      crs: { type: 'epsg', coordinateSystem: 'EPSG:4490' },
      camera: { center: [115, 35], scale: 1.25 },
      layers: [
        {
          id: 'roads',
          source: 'A',
          type: 'line',
          'source-layer': 'a',
          layout: { visibility: 'none' },
        },
      ],
    }),
    validate(layer) {
      if (layer.source !== 'A') throw new Error('Missing source');
    },
    restore: vi.fn(async () => {}),
  };
  const map = createScope<EmapServices, EmapEvents>({
    kind: 'emap',
    parents: [workspace],
    plugins: [
      (ctx) => {
        ctx.provide('mapPersistence', display);
      },
    ],
  });
  await map.ready;
  const installed = map.use(mapSnapshotPlugin);
  await installed.ready;
  const api = map.services.require('snapshot');
  const state = await api.capture();
  expect(state.camera?.center).toEqual([115, 35]);
  const layer = state.layers[0];
  await expect(
    api.restore({ ...state, layers: [layer, { ...layer, id: 'other', source: 'gone' }] }),
  ).rejects.toThrow(/Missing source/);
  expect(display.restore).not.toHaveBeenCalled();
  await api.restore(state);
  expect(display.restore).toHaveBeenCalledWith(display.read(), expect.any(Function));
  const extensions = { 'org.host': { tool: { version: 2 } } };
  await api.restore({ ...state, extensions });
  expect((await api.capture()).extensions).toEqual(extensions);
  await installed.dispose();
  expect(map.services.get('snapshot')).toBeUndefined();
  expect((await workspace.services.require('snapshot').capture()).sources.length).toBe(3);
  await map.dispose();
  await workspace.dispose();
});

it('keeps transient host state and temporary URLs out of the portable manifest', async () => {
  const api = createWorkspaceSnapshotService(persistence());
  const input = await api.capture();
  await expect(
    api.restore({
      ...input,
      connections: [
        {
          id: 'source',
          name: 'remote',
          type: 'url',
          url: 'https://example.test/data?temporary=1',
        },
      ],
    }),
  ).rejects.toThrow();
  const presentation = createMapSnapshotService({
    read() {
      return { crs: { type: 'epsg', coordinateSystem: 'EPSG:4326' }, layers: [] };
    },
    validate: vi.fn(),
    restore: vi.fn(),
  });
  const map = await presentation.capture();
  await expect(
    presentation.restore({ ...map, camera: { center: [0, 0], scale: 0 } }),
  ).rejects.toThrow();
});

it('restores a shared native catalog into a pristine workspace once, with fresh generations and CRS defaults', async () => {
  const initial = catalog();
  const first = new Catalog(initial.crs);
  const second = new Catalog();
  const access = new AccessPolicy();
  const caller = access.attach({ readOnly: false, editing: true });
  const assets = new MemoryAssetStore();
  first.publish({
    base: first.state,
    origin: 'system',
    sourceIds: initial.sources.map((source) => source.id),
    sources: new Map(
      initial.sources.map((snapshot) => [snapshot.id, { snapshot, generation: 'previous' }]),
    ),
    datasets: new Map(
      initial.datasets.map((dataset) => [
        dataset.id,
        { dataset, isDefault: true, changed: ['topology'] },
      ]),
    ),
  });
  const capture = createWorkspaceSnapshotService(
    createWorkspacePersistence(first, caller, assets, {}, access),
  );
  const restore = createWorkspaceSnapshotService(
    createWorkspacePersistence(second, caller, assets, {}, access),
  );
  const archive = await capture.capture();
  const extensions = { 'org.project': { name: 'project', version: 3 } };
  await restore.restore({ ...archive, extensions });
  expect((await restore.capture()).extensions).toEqual(extensions);
  expect(second.state.crs).toEqual(first.state.crs);
  expect(second.state.sources.get('A')?.generation).not.toBe('previous');
  expect(second.state.datasets.get('shared')?.isDefault).toBe(true);
  expect(second.state.datasets.get('shared')?.dataset.layers[1].shapes).toEqual(
    initial.datasets[0].layers[1].shapes,
  );
  expect(second.state.datasets.get('shared')?.generation).not.toBe(
    first.state.datasets.get('shared')?.generation,
  );
  const state = second.state;
  await expect(restore.restore(archive)).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  expect(second.state).toBe(state);
  first.dispose();
  second.dispose();
  access.dispose();
});

it('invalidates a capture awaiting policy and a restore awaiting assets when the caller is revoked', async () => {
  const source = persistence();
  const snapshot = await createWorkspaceSnapshotService(source).capture();
  const access = new AccessPolicy(async () => true);
  const caller = access.attach({ readOnly: false, editing: true });
  const target = new Catalog();
  const api = createWorkspaceSnapshotService(
    createWorkspacePersistence(target, caller, source.assets, {}, access),
  );
  const capture = api.capture();
  caller.invalidate();
  await expect(capture).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  const read = source.assets.read.bind(source.assets);
  const corrupt = vi.spyOn(source.assets, 'read').mockImplementationOnce(async (path) => {
    caller.invalidate();
    return read(path);
  });
  await expect(api.restore(snapshot)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(corrupt).toHaveBeenCalledOnce();
  expect(target.state.sources.size).toBe(0);
  target.dispose();
  access.dispose();
});

it('revokes outstanding restores before a plugin can publish into a new installation', async () => {
  const host = persistence();
  const snapshot = await createWorkspaceSnapshotService(host).capture();
  const workspace = createScope<WorkspaceServices, WorkspaceEvents>({
    kind: 'workspace',
    plugins: [
      (ctx) => {
        ctx.provide('workspacePersistence', host);
      },
    ],
  });
  await workspace.ready;
  const handle = workspace.use(snapshotPlugin);
  await handle.ready;
  const read = host.assets.read.bind(host.assets);
  const pending = vi.fn();
  vi.spyOn(host.assets, 'read').mockImplementationOnce(async (path) => {
    pending();
    await handle.dispose();
    await workspace.use(snapshotPlugin).ready;
    return read(path);
  });
  await expect(workspace.services.require('snapshot').restore(snapshot)).rejects.toMatchObject({
    code: 'SERVICE_DISPOSED',
  });
  expect(pending).toHaveBeenCalledOnce();
  expect(host.restore).not.toHaveBeenCalled();
  await workspace.dispose();
});
it('round trips only typed lineage references and declines runtime fields elsewhere', async () => {
  const base = catalog();
  const snapshot = { datasetId: 'shared', generation: 'original', revision: 2 };
  const lineage = [
    {
      operation: 'sources.save',
      version: '1',
      inputs: [{ sourceId: 'A', dataLayerId: 'a', snapshot }],
      parameters: {},
    },
  ];
  const api = createWorkspaceSnapshotService(
    persistence({ ...base, sources: base.sources.map((source) => ({ ...source, lineage })) }),
  );
  const state = await api.capture();
  expect(state.sources[0].lineage?.[0].inputs[0].snapshot).toEqual(snapshot);
  await expect(
    api.restore({ ...state, extensions: { host: { datasetId: 'hidden' } } }),
  ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
});

it('declines malformed origin metadata before restoring any dataset', async () => {
  const host = persistence(catalog());
  const api = createWorkspaceSnapshotService(host);
  const state = await api.capture();
  const original = { format: 'geojson', resources: [], time: '2026-12-31T09:00:00.000Z' };
  for (const origin of [
    { ...original, time: 'later' },
    { ...original, format: '' },
    { ...original, files: ['dir/file.json'] },
    { ...original, resources: [{ connectionId: '', resourceId: 'a', mode: 'cached' as const }] },
  ]) {
    const sources = state.sources.map((source) => ({ ...source, origin }));
    await expect(api.restore({ ...state, sources })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  }
  expect(host.restore).not.toHaveBeenCalled();
});

it('checks cancellation at the display host commit boundary after asynchronous projection', async () => {
  const state = {
    crs: { type: 'epsg' as const, coordinateSystem: 'EPSG:4326' as const },
    layers: [],
  };
  const publish = vi.fn();
  const api = createMapSnapshotService({
    read: () => state,
    validate: () => {},
    restore: async (next, check) => {
      await Promise.resolve();
      check();
      publish(next);
    },
  });
  const signal = { aborted: false, onAbort: () => () => {} };
  const restore = api.restore(await api.capture(), { signal });
  signal.aborted = true;
  await expect(restore).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(publish).not.toHaveBeenCalled();
});
