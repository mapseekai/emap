import { connectionPlugin, createWorkspace, editorPreset } from '../../../src/index';
import { describe, expect, it, vi } from 'vitest';
import { createArcCollection } from '../../../src/domain/data/arcs';
import { CRSDefinitions } from '../../../src/domain/geo/crs/crs';
import { visibleCommit, AccessPolicy } from '../../../src/engine/workspace/access';
import { stageGeoJSON } from '../../../src/engine/data/geojson';
import { type CatalogCommit, Catalog } from '../../../src/engine/workspace/catalog';
import { SourceController } from '../../../src/engine/workspace/sources';
import { ComputeMemory } from '../../../src/engine/compute/memory';
import { createDataAdapters } from '../../../src/runtime/plugins/data/adapters';
import {
  persistencePlugin,
  archivePlugin,
  snapshotPlugin,
  MemoryAssetStore,
} from '@mapseekai/emap/persistence';

const entry = (id: string, x = 0) => ({
  id,
  type: 'vector' as const,
  format: 'geojson',
  data: {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [x, 2] },
    id: 'P',
    properties: { name: id, nested: [1] },
  },
});
function create() {
  const catalog = new Catalog();
  const policy = new AccessPolicy();
  const host = policy.attach({ readOnly: false, editing: true });
  const controller = new SourceController(catalog, policy);
  return { controller, catalog, host, policy, sources: controller.bind(host) };
}
const pathEntry = (id: string, source?: string) => ({
  ...entry(id),
  target: source ? { source } : undefined,
  data: {
    type: 'LineString',
    coordinates: [
      [0, 0],
      [1, 1],
    ],
  },
});

it('warns only for CRS conversions and preserves unprojected precision after confirmation', async () => {
  const workspace = await createWorkspace({ crs: 'EPSG:3857' });
  const longitude = 120.12345678901234;
  try {
    const result = await workspace.sources.preflightSource({
      entries: [
        entry('converted', longitude),
        { ...entry('survey', longitude), preserveCrs: true },
        { ...entry('local', 100), crs: CRSDefinitions.WebMercator },
        { id: 'tiles', type: 'vector-tile', tiles: ['/roads/{z}/{x}/{y}.pbf'] },
      ],
    });
    if (result.status !== 'ready') throw Error(result.status);
    const { plan } = result;
    expect(plan.items.filter((item) => item.transform).map((item) => item.id)).toEqual([
      'converted',
    ]);
    expect(plan.items[0].finalCrs?.coordinateSystem).toBe('EPSG:3857');
    expect(plan.items[1].finalCrs?.coordinateSystem).toBe('EPSG:4326');
    expect(plan.items[3].action).toBe('register');
    expect(workspace.hasSource('converted')).toBe(false);
    await workspace.sources.confirmSource(plan);
    expect(workspace.getSource('converted')!.getBounds()![0]).toBeGreaterThan(13000000);
    expect(workspace.getSource('survey')!.getBounds()![0]).toBe(longitude);
    expect(workspace.getSource('local')!.getBounds()![0]).toBe(100);
  } finally {
    await workspace.dispose();
  }
});

function gatedImports() {
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const adapters = createDataAdapters();
  const original = adapters.topology.build.bind(adapters.topology);
  const build = vi.spyOn(adapters.topology, 'build');
  const policy = new AccessPolicy();
  const catalog = new Catalog(CRSDefinitions.WGS84, undefined, adapters);
  const controller = new SourceController(catalog, policy);
  const sources = controller.bind(policy.attach({ readOnly: false, editing: true }));
  const prepare = async (...entries: ReturnType<typeof pathEntry>[]) => {
    const result = await sources.preflightSource({ entries });
    if (result.status !== 'ready') throw Error(result.status);
    return result.plan;
  };
  build.mockImplementationOnce(async (input, signal) => {
    entered.resolve();
    await proceed.promise;
    return original(input, signal);
  });
  return {
    catalog,
    controller,
    sources,
    prepare,
    build,
    entered: entered.promise,
    release: proceed.resolve,
  };
}

describe('catalog import reservations', () => {
  it('serializes concurrent first creation by canonical default CRS before building', async () => {
    const { catalog, controller, sources, prepare, build, entered, release } = gatedImports();
    try {
      const a = await prepare(pathEntry('a'));
      const b = await prepare(pathEntry('b'));
      const first = sources.confirmSource(a);
      await entered;
      const second = sources.confirmSource(b);
      release();
      await first;
      await expect(second).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
      expect(build).toHaveBeenCalledTimes(1);
      expect([...catalog.state.sources.keys()]).toEqual(['a']);
    } finally {
      release();
      await controller.dispose();
    }
  });

  it('reserves all shared targets together and permits independent publication during a build', async () => {
    const { catalog, controller, sources, prepare, build, entered, release } = gatedImports();
    try {
      await sources.addSources([
        entry('left'),
        entry('alias'),
        { ...entry('right'), target: 'new' },
        { ...entry('other'), target: 'new' },
      ]);
      const a = await prepare(pathEntry('a', 'left'), pathEntry('b', 'right'));
      const b = await prepare(pathEntry('c', 'right'), pathEntry('d', 'alias'));
      const c = await prepare(pathEntry('e', 'other'));
      const first = sources.confirmSource(a);
      await entered;
      const second = sources.confirmSource(b);
      await sources.confirmSource(c);
      expect(build).toHaveBeenCalledTimes(2);
      release();
      await first;
      await expect(second).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
      expect(build).toHaveBeenCalledTimes(3);
      expect([...catalog.state.sources.keys()].slice(-3)).toEqual(['e', 'a', 'b']);
    } finally {
      release();
      await controller.dispose();
    }
  });

  it('cancels both a queued plan and a late topology result and releases their reservations', async () => {
    const { catalog, controller, sources, prepare, build, entered, release } = gatedImports();
    try {
      const a = await prepare(pathEntry('a'));
      const b = await prepare(pathEntry('b'));
      const first = sources.confirmSource(a);
      await entered;
      const second = sources.confirmSource(b);
      sources.cancelPlan(b.planId);
      await expect(second).rejects.toMatchObject({ code: 'CANCELLED' });
      sources.cancelPlan(a.planId);
      release();
      await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(build).toHaveBeenCalledTimes(1);
      expect(catalog.memory.stats.used).toBe(0);
      expect(catalog.state.sources.size).toBe(0);
      await sources.addSource('a', pathEntry('a'));
      expect(build).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await controller.dispose();
    }
  });
});

describe('plan, stage and commit native sources', () => {
  it('skips the topology plan and workspace scratch for a native point with orphan arcs', async () => {
    const { sources, catalog, controller } = create();
    const { layers } = stageGeoJSON(entry('p').data, { sourceId: 'p', layerId: 'p', name: 'p' });
    const arcs = createArcCollection(
      Uint32Array.of(2),
      Float64Array.of(0, 1),
      Float64Array.of(2, 3),
    );
    try {
      const proposal = await sources.preflightSource({
        entry: {
          id: 'points',
          target: 'new',
          type: 'vector',
          format: 'native',
          data: {
            kind: 'vector',
            id: 'n',
            name: 'n',
            layers,
            arcs,
            info: { crs: CRSDefinitions.WGS84 },
          },
        },
      });
      if (proposal.status !== 'ready') throw Error(proposal.status);
      expect(proposal.plan.buildCount).toBe(0);
      await sources.confirmSource(proposal.plan);
      expect(catalog.memory.stats.peaks.worker).toBe(0);
      expect(catalog.state.sources.has('points')).toBe(true);
    } finally {
      await controller.dispose();
    }
  });

  it('denies object and native input before building a candidate, and drops cancelled plan memory', async () => {
    const { catalog, host, policy, sources } = create();
    const tiny = new SourceController(catalog, policy, { maxBytes: 16 }).bind(host);
    await expect(tiny.addSource('p', entry('p'))).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
    const { layers } = stageGeoJSON(entry('p').data, { sourceId: 'p', layerId: 'p', name: 'p' });
    await expect(
      tiny.addSource('n', {
        type: 'vector',
        format: 'native',
        data: { kind: 'vector', id: 'n', name: 'n', layers, info: { crs: CRSDefinitions.WGS84 } },
      }),
    ).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
    const plan = await sources.preflightSource({ entry: entry('p') });
    if (plan.status !== 'ready') throw Error('Expected a retained plan');
    expect(plan.plan.items[0].estimatedBytes).toBeGreaterThan(16);
    expect(catalog.memory.stats.used).toBeGreaterThan(0);
    sources.cancelPlan(plan.plan.planId);
    expect(catalog.memory.stats.used).toBe(0);
    expect(catalog.state.sources.size).toBe(0);
  });
  it('drops both candidates when the second independent topology build fails', async () => {
    const workspace = await createWorkspace({ preset: editorPreset });
    try {
      await workspace.addSources([pathEntry('a'), { ...pathEntry('b'), target: 'new' }]);
      await workspace.history.clear();
      const catalog = workspace.ctx.workspaceData.catalog;
      const before = catalog.state;
      const memory = catalog.memory.stats.used;
      const publish = vi.fn();
      workspace.on('commit', publish);
      const pending = await workspace.sources.preflightSource({
        entries: [pathEntry('append-a', 'a'), pathEntry('append-b', 'b')],
      });
      if (pending.status !== 'ready') throw new Error('Expected two authorized targets');
      const kernel = catalog.adapters!.topology;
      const real = kernel.build.bind(kernel);
      const build = vi.spyOn(kernel, 'build');
      build.mockImplementationOnce(real);
      build.mockImplementationOnce(async () => {
        expect(catalog.memory.stats.owners.message).toBeGreaterThan(0);
        throw new Error('Second target failed');
      });
      await expect(workspace.sources.confirmSource(pending.plan)).rejects.toThrow(
        'Second target failed',
      );
      expect(build).toHaveBeenCalledTimes(2);
      expect(catalog.state).toBe(before);
      expect(catalog.memory.stats.used).toBe(memory);
      expect(workspace.history.canUndo()).toBe(false);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      await workspace.dispose();
    }
  });
  it('reserves topology scratch before calling a builder, preserving the active generation on failure', async () => {
    const policy = new AccessPolicy();
    const host = policy.attach({ readOnly: false, editing: true });
    const memory = new ComputeMemory(65536);
    const catalog = new Catalog(undefined, undefined, undefined, memory);
    const sources = new SourceController(catalog, policy).bind(host);
    await sources.addSource('point', entry('point'));
    const before = catalog.state;
    const used = memory.stats.used;
    const result = await sources.preflightSource({
      entry: {
        id: 'a',
        type: 'vector',
        data: {
          type: 'LineString',
          coordinates: [
            [0, 0],
            [1, 1],
          ],
        },
      },
    });
    if (result.status !== 'ready') throw Error('Expected a prepared import');
    const free = memory.hold('device', memory.limit - memory.stats.used);
    await expect(sources.confirmSource(result.plan)).rejects.toMatchObject({
      code: 'RESOURCE_LIMIT',
    });
    free();
    expect(catalog.state).toBe(before);
    expect(memory.stats.used).toBe(used);
    catalog.dispose();
    expect(memory.stats.used).toBe(0);
  });
  it('keeps the input and summary out of authoritative storage and consumes plans exactly once', async () => {
    const { sources, catalog } = create();
    const data = entry('rail');
    const preflight = await sources.preflightSource({ entry: data });
    expect(preflight.status).toBe('ready');
    if (preflight.status !== 'ready') throw Error();
    data.data.properties.name = 'modified';
    expect(sources.getSources()).toHaveLength(0);
    await sources.confirmSource({ ...preflight.plan, items: [], buildCount: 99 });
    await expect(sources.confirmSource(preflight.plan)).rejects.toMatchObject({
      code: 'STALE_REFERENCE',
    });
    const source = sources.getSource('rail')!;
    const ref = { sourceId: 'rail', dataLayerId: source.getLayers()[0].id, featureId: 'P' };
    const row = sources.getProperties(ref);
    expect(row.name).toBe('rail');
    (row.nested as number[]).push(2);
    expect(sources.getProperties(ref).nested).toEqual([1]);
    expect(catalog.state.crs).toMatchObject({ coordinateSystem: 'EPSG:4326' });
    await sources.removeSource('rail');
    await sources.addSource('rail', entry('rail'));
    expect(() => source.getLayers()).toThrowError(
      expect.objectContaining({ code: 'STALE_REFERENCE' }),
    );
  });
  it('remints layer identities on native transfer and captures row and column data before yielding', async () => {
    const { sources, catalog } = create();
    const staged = stageGeoJSON(entry('old').data, {
      sourceId: 'old',
      layerId: 'old-layer',
      name: 'old',
    });
    const native = {
      kind: 'vector',
      id: 'original',
      name: 'detached',
      layers: staged.layers,
      info: { crs: CRSDefinitions.WGS84 },
    };
    const loading = sources.addSource('mine', { type: 'vector', format: 'native', data: native });
    const first = native.layers[0];
    if (first.geometry_type !== 'point' || !first.data) throw Error();
    first.shapes.xx[0] = 15;
    first.data.getRecordAt(0).name = 'modified';
    await loading;
    const source = sources.getSource('mine')!;
    expect(source.getBounds()).toEqual([0, 2, 0, 2]);
    const { id } = source.getLayers()[0];
    expect(id).not.toBe('old-layer');
    expect(sources.getProperties({ sourceId: 'mine', dataLayerId: id, featureId: 'P' }).name).toBe(
      'old',
    );
    expect(catalog.state.datasets.has('original')).toBe(false);
  });
  it('asks for missing non-GeoJSON metadata and binds a one-use answer to the original caller', async () => {
    const catalog = new Catalog();
    const policy = new AccessPolicy();
    const files = vi.fn(async () => [
      stageGeoJSON(entry('a').data, { sourceId: 'a', layerId: 'layer', name: 'a' }),
    ]);
    const controller = new SourceController(catalog, policy, { files });
    const sources = controller.bind(policy.attach({ editing: true, readOnly: false }));
    const other = controller.bind(policy.attach({ editing: true, readOnly: false }));
    const request = {
      entry: { id: 'a', type: 'vector' as const, data: new File(['local file'], 'u.shp') },
    };
    const result = await sources.preflightSource(request);
    expect(result.status).toBe('needs-input');
    if (result.status !== 'needs-input') throw Error();
    request.entry.id = 'mutated';
    await expect(
      other.resumeSource(result.requestId, { sourceCrs: CRSDefinitions.WGS84 }),
    ).rejects.toMatchObject({ code: 'STALE_REFERENCE' });
    const updated = await sources.resumeSource(result.requestId, {
      sourceCrs: CRSDefinitions.WebMercator,
    });
    if (updated.status !== 'ready') throw Error();
    await expect(
      sources.resumeSource(result.requestId, { sourceCrs: CRSDefinitions.WGS84 }),
    ).rejects.toMatchObject({ code: 'STALE_REFERENCE' });
    await sources.confirmSource(updated.plan);
    expect(sources.getSource('a')!.getCRS()).toMatchObject({ coordinateSystem: 'EPSG:3857' });
  });
  it('checks the total input bytes before cloning or opening any member', async () => {
    const policy = new AccessPolicy();
    const files = vi.fn();
    const sources = new SourceController(new Catalog(), policy, { files, maxBytes: 8 }).bind(
      policy.attach({ editing: true, readOnly: false }),
    );
    const file = (id: string) => ({
      id,
      type: 'vector' as const,
      data: new File(['12345'], id + '.shp'),
    });
    await expect(sources.addSources([file('a'), file('b')])).rejects.toMatchObject({
      code: 'RESOURCE_LIMIT',
    });
    expect(files).not.toHaveBeenCalled();
  });
  it('admits just one concurrent default target and does not auto-promote explicit new', async () => {
    const { sources, catalog } = create();
    const before = await sources.preflightSource({ entry: entry('x') });
    if (before.status !== 'ready') throw Error();
    await sources.addSources([entry('a'), entry('b'), { ...entry('c'), target: 'new' }]);
    await expect(sources.confirmSource(before.plan)).rejects.toMatchObject({
      code: 'VERSION_CONFLICT',
    });
    expect(catalog.state.datasets.size).toBe(2);
    await sources.removeSource('a');
    await sources.removeSource('b');
    await sources.addSource('d', entry('d'));
    expect(catalog.state.datasets.size).toBe(2);
    expect(sources.hasSource('x')).toBe(false);
  });
  it('fails a whole batch and rejects stale authorization and wrong callers before publishing', async () => {
    const { catalog, controller, sources, policy } = create();
    const listener = vi.fn();
    catalog.on('commit', listener);
    await expect(
      sources.addSources([
        entry('a'),
        { ...entry('b'), data: { type: 'Point', coordinates: [0, Infinity] } },
      ]),
    ).rejects.toThrow();
    const ready = await sources.preflightSource({ entry: entry('one') });
    if (ready.status !== 'ready') throw Error();
    const other = controller.bind(
      policy.attach({ editing: true, readOnly: false, instanceId: 'b' }),
    );
    await expect(other.confirmSource(ready.plan)).rejects.toMatchObject({
      code: 'STALE_REFERENCE',
    });
    await policy.invalidate([]);
    await expect(sources.confirmSource(ready.plan)).rejects.toThrow();
    expect(catalog.state.sources.size).toBe(0);
    expect(listener).not.toHaveBeenCalled();
  });
  it('checks all bound map references at confirmation and never detaches an unplanned display', async () => {
    const { sources, catalog } = create();
    await sources.addSource('a', entry('a'));
    const refs = [{ instanceId: 'v', layerId: 'first' }];
    const detach = vi.fn();
    catalog.bind({ references: () => refs, detach });
    const plan = await sources.preflightRemoveSource('a');
    await expect(sources.removeSource('a')).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
    refs.push({ instanceId: 'v2', layerId: 'other' });
    await expect(sources.confirmRemoveSource(plan, { detachLayers: true })).rejects.toMatchObject({
      code: 'VERSION_CONFLICT',
    });
    expect(detach).not.toHaveBeenCalled();
    expect(sources.hasSource('a')).toBe(true);
    const second = await sources.preflightRemoveSource('a');
    await sources.confirmRemoveSource(second, { detachLayers: true });
    expect(detach).toHaveBeenCalledWith(refs);
  });
  it('uses the declared CRS without moving earlier data and rejects inconsistent metadata', async () => {
    const { sources, catalog } = create();
    await sources.addSources([
      { ...entry('a'), crs: CRSDefinitions.WebMercator },
      { ...entry('b'), preserveCrs: true },
    ]);
    expect(catalog.state.datasets.size).toBe(2);
    expect(catalog.state.crs).toMatchObject({ coordinateSystem: 'EPSG:3857' });
    const conflict = await sources.preflightSource({
      entry: { ...entry('c'), crs: CRSDefinitions.WebMercator, sourceCrs: CRSDefinitions.WGS84 },
    });
    expect(conflict).toEqual({ status: 'rejected', code: 'CRS_CONFLICT' });
  });
});

function linked(id = 'linked') {
  return {
    id,
    type: 'vector' as const,
    resources: [{ connectionId: 'cn', resourceId: id, mode: 'linked' as const }],
  };
}

it.each([true, false])(
  'keeps complete layers readable in a partial source (shared connection: %s)',
  async (shared) => {
    const assets = new MemoryAssetStore();
    const workspace = await createWorkspace({
      preset: editorPreset,
      plugins: [connectionPlugin, persistencePlugin, archivePlugin, snapshotPlugin],
      assets,
    });
    try {
      const remote = shared ? 'cache' : 'remote';
      for (const connectionId of new Set(['cache', remote])) {
        workspace.connections.register(
          { type: 'file', id: connectionId, name: connectionId, assetId: connectionId },
          async () => ({
            list: async () => [],
            close: async () => {},
            read: async (id) => ({
              value: { ...entry(id, id === 'offline' ? 1 : 20).data, id },
              externalRevision: 'r1',
              complete: true,
            }),
          }),
        );
      }
      await workspace.addSource('mixed', {
        type: 'vector',
        resources: [
          { connectionId: 'cache', resourceId: 'offline', mode: 'cached' },
          { connectionId: remote, resourceId: 'online', mode: 'linked' },
        ],
      });
      const source = workspace.getSource('mixed')!;
      const layers = source.getLayers();
      expect(layers).toHaveLength(2);
      expect(layers[0].name).toBe(layers[1].name);
      const refs = layers.map(({ id }) => ({ sourceId: 'mixed', dataLayerId: id }));
      const [cached, linked] = refs.map((ref) => ({
        ...ref,
        featureId: workspace.features.ids(ref).items[0],
      }));
      const version = workspace.sources.getVersion('mixed');
      const manifest = await workspace.snapshot.capture();
      const snapshot = workspace.features.snapshot(linked);
      const prepared = await workspace.sources.preflightSource({
        entry: { ...pathEntry('append'), target: { source: 'mixed' } },
      });
      if (prepared.status !== 'ready') throw Error(prepared.status);
      await workspace.connections.disconnect(remote);
      expect(source.status).toBe('partial');
      expect(source.readOnly).toBe(true);
      expect(source.capabilities).toMatchObject({
        read: true,
        edit: false,
        exportCopy: false,
        writeBack: false,
      });
      expect(source.getLayers()).toEqual([layers[0]]);
      expect(workspace.features.ids(cached).items).toEqual(['offline']);
      expect(workspace.features.get(cached).properties?.name).toBe('offline');
      expect(workspace.getProperties(cached).name).toBe('offline');
      expect(workspace.sources.getFields(cached)).toEqual(expect.any(Array));
      expect(workspace.sources.isCurrent(version)).toBe(false);
      for (const read of [
        () => workspace.features.ids(linked),
        () => workspace.features.fromRow(linked, 0, snapshot),
        () => workspace.getProperties(linked),
        () => workspace.sources.getFields(linked),
        () => source.getBounds(),
      ])
        expect(read).toThrowError(expect.objectContaining({ code: 'RESOURCE_UNAVAILABLE' }));
      await expect(workspace.sources.confirmSource(prepared.plan)).rejects.toMatchObject({
        code: 'VERSION_CONFLICT',
      });
      await expect(workspace.attributes.update(cached, { name: 'edited' })).rejects.toMatchObject({
        code: 'ACCESS_DENIED',
      });
      await expect(workspace.persistence.save('mixed')).rejects.toMatchObject({
        code: 'RESOURCE_UNAVAILABLE',
      });
      await expect(workspace.persistence.exportCopy('mixed')).rejects.toMatchObject({
        code: 'RESOURCE_UNAVAILABLE',
      });
      await expect(
        workspace.sources.exportSource('mixed', { layer: linked.dataLayerId }),
      ).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' });
      const file = await workspace.sources.exportSource('mixed', { layer: cached.dataLayerId });
      expect(new TextDecoder().decode(file)).toContain('offline');
      expect(workspace.hasSource('append')).toBe(false);
      await workspace.connections.reconnect(remote);
      expect(source.status).toBe('ready');
      expect(workspace.sources.isCurrent(version)).toBe(true);
      expect(workspace.features.ids(linked).items).toEqual(['online']);
      expect(workspace.getProperties(cached).name).toBe('offline');
      expect(source.getLayers()).toEqual(layers);
      const reopened = await createWorkspace({ plugins: [archivePlugin, snapshotPlugin], assets });
      try {
        await reopened.snapshot.restore(manifest);
        expect(reopened.getSource('mixed')!.status).toBe('partial');
        expect(reopened.features.ids(cached).items).toEqual(['offline']);
        expect(() => reopened.features.ids(linked)).toThrowError(
          expect.objectContaining({ code: 'RESOURCE_UNAVAILABLE' }),
        );
      } finally {
        await reopened.dispose();
      }
    } finally {
      await workspace.dispose();
    }
  },
);

describe('source leases and workspace shutdown', () => {
  it.each(['add', 'preflight'])(
    'aborts %s during a pending provider read and waits for physical release',
    async (action) => {
      const workspace = await createWorkspace({ plugins: [connectionPlugin] });
      const sources = workspace.sources;
      const start = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const closing = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const close = vi.fn(async () => {
        closing.resolve();
        await release.promise;
      });
      workspace.connections.register(
        { type: 'file', id: 'cn', name: 'cn', assetId: 'a' },
        async () => ({
          close,
          list: async () => [],
          read: async () => {
            start.resolve();
            await finish.promise;
            return { value: entry('linked').data, complete: true };
          },
        }),
      );
      const pending =
        action === 'preflight'
          ? sources.preflightSource({ entry: linked() }).then(
              (result) => result.status === 'ready',
              () => false,
            )
          : sources.addSource('linked', linked()).then(
              () => true,
              () => false,
            );
      await start.promise;
      const done = vi.fn();
      const disposal = workspace.dispose().then(done);
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(done).not.toHaveBeenCalled();
        finish.resolve();
        await closing.promise;
        expect(done).not.toHaveBeenCalled();
        expect(() => sources.addSource('late', entry('late'))).toThrow();
        release.resolve();
        expect(await pending).toBe(false);
        await disposal;
        expect(close).toHaveBeenCalledTimes(1);
      } finally {
        finish.resolve();
        release.resolve();
        await disposal;
      }
    },
  );
  it('aborts a resumed request before a late reader can register a new plan', async () => {
    const wait = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<AbortSignal>();
    const policy = new AccessPolicy();
    const controller = new SourceController(new Catalog(), policy, {
      files: async (_files, { signal }) => {
        if (calls++) {
          if (!signal) throw new Error('Decoder did not receive a lifetime signal');
          entered.resolve(signal);
          await wait.promise;
        }
        return [stageGeoJSON(entry('a').data, { sourceId: 'a', layerId: 'l', name: 'one' })];
      },
    });
    let calls = 0;
    const sources = controller.bind(policy.attach({ editing: true, readOnly: false }));
    const question = await sources.preflightSource({
      entry: { id: 'a', type: 'vector', data: new File(['test'], 'input.shp') },
    });
    if (question.status !== 'needs-input') throw Error(question.status);
    const result = sources.resumeSource(question.requestId, { sourceCrs: CRSDefinitions.WGS84 });
    const signal = await entered.promise;
    const disposal = controller.dispose();
    expect(signal.aborted).toBe(true);
    wait.resolve();
    await expect(result).resolves.toMatchObject({ status: 'rejected' });
    await disposal;
    expect(controller.catalog.state.sources.size).toBe(0);
    await expect(sources.addSource('late', entry('late'))).rejects.toMatchObject({
      code: 'SERVICE_DISPOSED',
    });
  });
  it('cancels the final authorization of a consumed plan and closes the provider once', async () => {
    const enter = Promise.withResolvers<void>();
    const wait = Promise.withResolvers<boolean>();
    let confirm = false;
    const workspace = await createWorkspace({
      plugins: [connectionPlugin],
      authorize: ({ action }) => {
        if (action === 'manage' && confirm) {
          enter.resolve();
          return wait.promise;
        }
        return true;
      },
    });
    const close = vi.fn(async () => {});
    workspace.connections.register(
      { type: 'file', id: 'cn', name: 'cn', assetId: 'a' },
      async () => ({
        close,
        list: async () => [],
        read: async () => ({ value: entry('linked').data, complete: true }),
      }),
    );
    try {
      const ready = await workspace.sources.preflightSource({ entry: linked() });
      if (ready.status !== 'ready') throw Error(ready.status);
      confirm = true;
      const pending = workspace.sources.confirmSource(ready.plan).then(
        () => true,
        () => false,
      );
      await enter.promise;
      await workspace.dispose();
      expect(await pending).toBe(false);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      wait.resolve(true);
      await workspace.dispose();
    }
  });
  it('requires connected owners for reads and a pending topology join', async () => {
    const workspace = await createWorkspace({ plugins: [connectionPlugin] });
    try {
      workspace.connections.register(
        { type: 'file', id: 'cn', name: 'cn', assetId: 'a' },
        async () => ({
          close: async () => {},
          list: async () => [],
          read: async () => ({ value: entry('linked').data, complete: true }),
        }),
      );
      await workspace.addSource('linked', linked());
      const source = workspace.getSource('linked')!;
      const ref = { sourceId: 'linked', dataLayerId: source.getLayers()[0].id, featureId: 'P' };
      const snapshot = workspace.features.snapshot(ref);
      const point = workspace.topology.point(ref, 0);
      expect(workspace.features.get(ref).properties?.name).toBe('linked');
      const prepared = await workspace.sources.preflightSource({
        entry: { ...entry('other'), target: { source: 'linked' } },
      });
      if (prepared.status !== 'ready') throw Error(prepared.status);
      await workspace.connections.disconnect('cn');
      expect(source.status).toBe('unavailable');
      for (const read of [
        () => workspace.getProperties(ref),
        () => workspace.features.get(ref),
        () => workspace.features.ids(ref),
        () => workspace.features.fromRow(ref, 0, snapshot),
        () => workspace.features.bounds(ref),
        () => workspace.topology.inspect(point),
      ]) {
        expect(read).toThrowError(expect.objectContaining({ code: 'RESOURCE_UNAVAILABLE' }));
      }
      await expect(workspace.sources.confirmSource(prepared.plan)).rejects.toThrow();
      expect(workspace.hasSource('other')).toBe(false);
    } finally {
      await workspace.dispose();
    }
  });
  it('invalidates a shared path address on removal without revising surviving rows', async () => {
    const workspace = await createWorkspace({ preset: editorPreset });
    const line = (id: string, x: number) => ({
      ...entry(id),
      data: {
        ...entry(id).data,
        geometry: {
          type: 'LineString',
          coordinates: [
            [x, 0],
            [x + 1, 0],
          ],
        },
      },
    });
    try {
      await workspace.addSources([line('left', 0), line('right', 1)]);
      const ref = {
        sourceId: 'left',
        dataLayerId: workspace.getSource('left')!.getLayers()[0].id,
        featureId: 'P',
      };
      const previous = workspace.features.describe(ref);
      const address = () => workspace.topology.vertex(workspace.topology.parts(ref)[0][0], 1);
      const held = address();
      expect(workspace.topology.inspect(held).owners).toHaveLength(2);
      await workspace.history.clear();
      await workspace.removeSource('right');
      const current = workspace.features.describe(ref);
      expect(current.snapshot.topologyRevision).toBeGreaterThan(previous.snapshot.topologyRevision);
      expect(current.snapshot.geometryRevision).toBeGreaterThan(previous.snapshot.geometryRevision);
      expect(current.rowRevision).toBe(previous.rowRevision);
      expect(current.attributeRevision).toBe(previous.attributeRevision);
      expect(current.schemaRevision).toBe(previous.schemaRevision);
      expect(() => workspace.topology.inspect(held)).toThrow();
      expect(workspace.topology.inspect(address()).owners).toHaveLength(1);
    } finally {
      await workspace.dispose();
    }
  });
});

describe('source publication to authorized callers', () => {
  it('isolates nested extents per reader and excludes private target fields on shared datasets', async () => {
    const { catalog, host, sources, controller } = create();
    const policy = new AccessPolicy(({ sourceIds }) => !sourceIds?.includes('hidden'));
    const reader = policy.attach({ readOnly: true, editing: false });
    const events: CatalogCommit[] = [];
    catalog.on<CatalogCommit>('commit', (event) => events.push(event));
    try {
      await sources.addSources([entry('public'), entry('hidden', 20)]);
      await reader.refresh(['public', 'hidden']);
      const event = events[0];
      const layer = sources.getSource('public')!.getLayers()[0];
      const feature = { sourceId: 'public', dataLayerId: layer.id, featureId: 'P' };
      const extent = event.receipt.impact.datasets[0].after!;
      const crs = {
        type: 'projjson' as const,
        aliases: ['local'],
        coordinateSystem: { datum: { name: 'original' } },
      };
      const receipt = {
        ...event.receipt,
        impact: {
          ...event.receipt.impact,
          features: [{ ...feature, privateOwner: 'hidden' }],
          datasets: [{ datasetId: event.receipt.after[0].datasetId, after: { ...extent, crs } }],
        },
      };
      const change = { ...event, receipt };
      const first = visibleCommit(change, host)!;
      const second = visibleCommit(change, host)!;
      const after = first.impact.datasets[0].after!;
      Object.assign(after.bounds, { 0: -123 });
      after.crs.aliases!.push('changed');
      if (after.crs.type !== 'projjson') throw new Error('Missing PROJJSON');
      Object.assign(after.crs.coordinateSystem.datum as object, { name: 'changed' });
      expect(second.impact.datasets).toEqual(receipt.impact.datasets);
      expect(second.impact.datasets[0].after!.bounds[0]).not.toBe(-123);
      expect(crs.aliases).toEqual(['local']);
      expect(crs.coordinateSystem.datum.name).toBe('original');
      expect(visibleCommit(change, reader)?.impact).toMatchObject({
        sourceIds: ['public'],
        dataLayerIds: [layer.id],
        datasets: [],
      });
      expect(visibleCommit(change, reader)?.impact.features).toEqual([feature]);
    } finally {
      policy.dispose();
      await controller.dispose();
    }
  });
  it.each(['all', 'subset', 'none'])(
    'delivers one atomic, scoped batch for %s read access',
    async (mode) => {
      const workspace = await createWorkspace({
        plugins: [connectionPlugin],
        authorize: ({ action, sourceIds }) =>
          action !== 'read' ||
          mode === 'all' ||
          (mode === 'subset' && !sourceIds?.includes('hidden')),
      });
      const received = vi.fn<(receipt: CatalogCommit['receipt'], visible: string[]) => void>();
      try {
        workspace.on('commit', (receipt) =>
          received(
            receipt,
            workspace.getSources().map((source) => source.id),
          ),
        );
        await workspace.addSources([entry('public'), entry('hidden', 20)]);
        const ids = mode === 'all' ? ['public', 'hidden'] : mode === 'subset' ? ['public'] : [];
        expect(workspace.getSources().map((source) => source.id)).toEqual(ids);
        expect(received).toHaveBeenCalledTimes(ids.length ? 1 : 0);
        if (!ids.length) return;
        const [receipt, visible] = received.mock.calls[0];
        expect(receipt.impact.sourceIds).toEqual(ids);
        expect(visible).toEqual(ids);
        expect(receipt.impact.dataLayerIds).toEqual(
          ids.map((id) => workspace.getSource(id)!.getLayers()[0].id),
        );
        expect(receipt.impact.datasets).toHaveLength(mode === 'all' ? 1 : 0);
        expect(receipt.after).toHaveLength(mode === 'all' ? 1 : 0);
        expect(receipt.before).toEqual([]);
        if (mode === 'subset') expect(JSON.stringify(receipt)).not.toContain('hidden');
      } finally {
        await workspace.dispose();
      }
    },
  );
  it('installs no read grants when publication throws and honors per-instance visibility on retry', async () => {
    const catalog = new Catalog();
    const policy = new AccessPolicy(
      ({ instanceId, action, sourceIds }) =>
        action !== 'read' || !instanceId || sourceIds?.includes(instanceId) === true,
    );
    const host = policy.attach({ editing: true, readOnly: false });
    const a = policy.attach({ editing: true, readOnly: false, instanceId: 'a' });
    const b = policy.attach({ editing: true, readOnly: false, instanceId: 'b' });
    const controller = new SourceController(catalog, policy);
    const sources = controller.bind(host);
    const batch = [entry('a'), entry('b')];
    const publish = vi.spyOn(catalog, 'publish').mockImplementationOnce(() => {
      throw new Error('publication failed');
    });
    await expect(sources.addSources(batch)).rejects.toThrow('publication failed');
    expect(host.readable('a')).toBe(false);
    expect(a.readable('a')).toBe(false);
    expect(b.readable('b')).toBe(false);
    publish.mockRestore();
    const left = vi.fn(),
      right = vi.fn();
    catalog.on<CatalogCommit>('commit', (event) => {
      left(visibleCommit(event, a));
      right(visibleCommit(event, b));
    });
    await sources.addSources(batch);
    expect(left).toHaveBeenCalledWith(
      expect.objectContaining({
        impact: expect.objectContaining({ sourceIds: ['a'], datasets: [] }),
      }),
    );
    expect(right).toHaveBeenCalledWith(
      expect.objectContaining({
        impact: expect.objectContaining({ sourceIds: ['b'], datasets: [] }),
      }),
    );
    expect(
      controller
        .bind(a)
        .getSources()
        .map((source) => source.id),
    ).toEqual(['a']);
    expect(
      controller
        .bind(b)
        .getSources()
        .map((source) => source.id),
    ).toEqual(['b']);
    a.close();
    await sources.addSource('c', entry('c'));
    expect(left.mock.calls.at(-1)?.[0]).toBeUndefined();
    await controller.dispose();
  });
  it('rechecks existing owners after the last asynchronous authorization', async () => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<boolean>();
    let pending = false;
    const workspace = await createWorkspace({
      plugins: [connectionPlugin],
      authorize: ({ action }) => {
        if (action === 'manage' && pending) {
          entered.resolve();
          return finish.promise;
        }
        return true;
      },
    });
    try {
      workspace.connections.register(
        { type: 'file', id: 'cn', name: 'cn', assetId: 'a' },
        async () => ({
          close: async () => {},
          list: async () => [],
          read: async () => ({ value: entry('linked').data, complete: true }),
        }),
      );
      await workspace.addSource('linked', linked());
      const result = await workspace.sources.preflightSource({
        entry: { ...entry('joined'), target: { source: 'linked' } },
      });
      if (result.status !== 'ready') throw Error(result.status);
      pending = true;
      const confirmed = workspace.sources.confirmSource(result.plan);
      await entered.promise;
      await workspace.connections.disconnect('cn');
      finish.resolve(true);
      await expect(confirmed).rejects.toThrow();
      expect(workspace.hasSource('joined')).toBe(false);
    } finally {
      finish.resolve(true);
      await workspace.dispose();
    }
  });
});
