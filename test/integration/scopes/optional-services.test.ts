import { elevationGrid } from '../../fixtures/workspace/shared-project';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  composePresets,
  defineComponent,
  publish,
  replacePlugin,
  removePlugin,
} from '@mapseekai/emap/runtime';
import { viewerPreset } from '@mapseekai/emap/presets/viewer';
import { editorPreset } from '@mapseekai/emap/presets/editor';
import {
  connectionPlugin,
  createWorkspace,
  dataPlugin,
  CRSDefinitions,
  featuresPlugin,
  crsPlugin,
  createCRSService,
  headlessPreset,
  indexPlugin,
  rasterPlugin,
  validationPlugin,
} from '@mapseekai/emap/presets/headless';

const line = {
  type: 'vector' as const,
  data: {
    type: 'LineString',
    coordinates: [
      [0, 0],
      [2, 3],
    ],
  },
};

it.each([headlessPreset, viewerPreset, editorPreset])(
  'omits all optional data services until explicitly requested',
  async (preset) => {
    const w = await createWorkspace({ preset });
    onTestFinished(() => w.dispose());
    for (const key of ['indexes', 'connections', 'rasters', 'validators'] as const)
      expect(w.services.has(key)).toBe(false);
    await w.addSource('route', line);
    expect(w.getSource('route')!.getLayers()).toHaveLength(1);
  },
);

it('loads and queries an in-memory line without optional services or a DOM', async () => {
  const w = await createWorkspace();
  onTestFinished(() => w.dispose());
  expect(w.services.list().toSorted()).toEqual([
    'crsService',
    'features',
    'query',
    'sources',
    'topology',
  ]);
  await w.addSource('route', line);
  const layer = { sourceId: 'route', dataLayerId: w.getSource('route')!.getLayers()[0].id };
  expect(w.query.features(layer, { bounds: [0, 0, 2, 3] }).count).toBe(1);
  expect(() => w.indexes).toThrowError(expect.objectContaining({ code: 'SERVICE_UNAVAILABLE' }));
  await expect(w.addSource('tiles', { type: 'raster', data: {} })).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });
  expect(w.hasSource('tiles')).toBe(false);
  await expect(
    w.addSource('linked', {
      type: 'vector',
      resources: [{ connectionId: 'disk', resourceId: 'file', mode: 'linked' }],
    }),
  ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  const index = w.use(indexPlugin);
  await index.ready;
  const old = w.indexes;
  expect(old.prebuild(layer).featureBytes).toBeGreaterThan(0);
  await index.dispose();
  expect(() => old.stats(layer)).toThrowError(
    expect.objectContaining({ code: 'SERVICE_DISPOSED' }),
  );
  expect(w.features.describe(layer).count).toBe(1);
  await w.removeSource('route');
  expect(w.getSources()).toEqual([]);
});

it('installs and unloads optional services independently, guarding connection leases', async () => {
  const w = await createWorkspace({ preset: { workspace: [dataPlugin, featuresPlugin] } });
  onTestFinished(() => w.dispose());
  const provider = w.use(connectionPlugin);
  await provider.ready;
  const close = vi.fn(async () => {});
  const old = w.connections;
  old.register({ id: 'disk', name: 'Local', type: 'file', assetId: 'records' }, async () => ({
    list: async () => [],
    close,
    read: async () => ({ value: line.data, complete: true }),
  }));
  await w.addSource('import', {
    type: 'vector',
    resources: [{ connectionId: 'disk', resourceId: 'file', mode: 'linked' }],
  });
  await expect(provider.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  expect(w.connections).toBe(old);
  expect(close).not.toHaveBeenCalled();
  await w.removeSource('import');
  await provider.dispose();
  expect(close).toHaveBeenCalledOnce();
  expect(() => old.configurations()).toThrowError(
    expect.objectContaining({ code: 'SERVICE_DISPOSED' }),
  );
  const second = w.use(connectionPlugin);
  await second.ready;
  await provider.dispose();
  expect(w.connections.configurations()).toEqual([]);
  await second.dispose();
  for (const [plugin, key] of [
    [rasterPlugin, 'rasters'],
    [validationPlugin, 'validators'],
  ] as const) {
    const installation = w.use(plugin);
    await installation.ready;
    expect(w.services.has(key)).toBe(true);
    expect(w.services.has('connections')).toBe(false);
    await installation.dispose();
    expect(w.services.has(key)).toBe(false);
    expect(w.getSources()).toEqual([]);
  }
});

it('substitutes an index provider and omits the other optional providers in a composed plan', async () => {
  const substitute = defineComponent({
    name: 'fixture.spatial',
    provides: ['indexes'],
    apply(ctx) {
      publish(ctx, 'indexes', {
        stats: () => {
          throw new Error('Test index reached');
        },
        prebuild: () => {
          throw new Error('Test index reached');
        },
        clear: async () => {},
      });
    },
  });
  const indexed = composePresets(headlessPreset, { workspace: [indexPlugin] });
  const preset = replacePlugin(indexed, indexPlugin, substitute);
  const w = await createWorkspace({ preset });
  onTestFinished(() => w.dispose());
  expect(w.services.has('connections')).toBe(false);
  expect(() => w.indexes.stats({ sourceId: 'x', dataLayerId: 'y' })).toThrow('Test index reached');
  expect(w.getSources()).toEqual([]);
});

it('protects raster and connection providers while samples are still in use', async () => {
  const w = await createWorkspace({ preset: { workspace: [dataPlugin] }, crs: 'EPSG:4490' });
  onTestFinished(() => w.dispose());
  const connections = w.use(connectionPlugin);
  const raster = w.use(rasterPlugin);
  await Promise.all([connections.ready, raster.ready]);
  elevationGrid(null).register(w);
  await w.addSource('grid', {
    type: 'raster',
    resources: [{ connectionId: 'imagery', resourceId: 'dem', mode: 'linked' }],
  });
  await expect(raster.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  await expect(connections.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  expect(w.rasters.describe('grid')).toMatchObject({ kind: 'raster', readOnly: true });
  await w.removeSource('grid');
  await raster.dispose();
  await connections.dispose();
  expect(w.services.has('rasters')).toBe(false);
  expect(w.services.has('connections')).toBe(false);
});

it.each(['cancel', 'confirm'])(
  'retains the raster decoder through preflight and %s',
  async (action) => {
    const w = await createWorkspace({ preset: { workspace: [dataPlugin] }, crs: 'EPSG:4490' });
    onTestFinished(() => w.dispose());
    const raster = w.use(rasterPlugin);
    await raster.ready;
    const { provider } = elevationGrid(null);
    const draft = await w.sources.preflightSource({
      entry: { id: 'grid', type: 'raster', data: provider },
    });
    if (draft.status !== 'ready') throw new Error('Expected a readable raster');
    await expect(raster.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
    if (action === 'confirm') {
      await w.sources.confirmSource(draft.plan);
      expect(w.rasters.describe('grid')).toMatchObject({ kind: 'raster', readOnly: true });
      await expect(raster.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
      await w.removeSource('grid');
    } else {
      w.sources.cancelPlan(draft.plan.planId);
      expect(w.hasSource('grid')).toBe(false);
    }
    await raster.dispose();
    expect(w.services.has('rasters')).toBe(false);
    expect(provider.dispose).not.toHaveBeenCalled();
  },
);

it('substitutes data readers and storage CRS parsing independently, including live unload and rebind', async () => {
  const service = createCRSService();
  service.register({ ...CRSDefinitions.WGS84, aliases: ['test:geographic'] });
  const custom = defineComponent({
    name: 'fixture.coordinates',
    provides: ['crsService'],
    apply(ctx) {
      publish(ctx, 'crsService', service);
    },
  });
  const preset = replacePlugin(headlessPreset, crsPlugin, custom);
  const w = await createWorkspace({ preset: removePlugin(preset, featuresPlugin) });
  onTestFinished(() => w.dispose());
  const query = w.query;
  expect(w.services.has('features')).toBe(false);
  const dataset = {
    type: 'vector' as const,
    data: { type: 'Point', coordinates: [0, 1] },
    crs: { type: 'epsg' as const, coordinateSystem: 'EPSG:4326' as const },
  };
  await w.addSource('test', dataset);
  const layer = { sourceId: 'test', dataLayerId: w.getSource('test')!.getLayers()[0].id };
  const real = w.use(featuresPlugin);
  await real.ready;
  const original = w.features;
  expect(original.describe(layer).count).toBe(1);
  const details = original.describe(layer);
  await real.dispose();
  expect(() => original.describe(layer)).toThrowError(
    expect.objectContaining({ code: 'SERVICE_DISPOSED' }),
  );
  const memory = defineComponent({
    name: 'fixture.features',
    provides: ['features'],
    apply(ctx) {
      publish(ctx, 'features', {
        snapshot: () => details.snapshot,
        ids: () => ({ items: [0], offset: 0, count: 1, snapshot: details.snapshot }),
        fromRow: () => ({ ...layer, featureId: 0 }),
        get: () => ({ feature: { ...layer, featureId: 0 }, row: 0, snapshot: details.snapshot }),
        page: () => ({ items: [], offset: 0, count: 0, snapshot: details.snapshot }),
        async *batches() {
          yield { items: [], offset: 0, count: 0, snapshot: details.snapshot };
        },
        bounds: () => undefined,
        describe: () => ({ ...details, name: 'fixture' }),
      });
    },
  });
  const replacement = w.use(memory);
  await replacement.ready;
  expect(w.features.describe(layer).name).toBe('fixture');
  expect(w.query).toBe(query);
  expect(query.features(layer, { bounds: [-1, -1, 1, 1] }).count).toEqual(1);
  expect(w.services.require('crsService').parse('test:geographic')).toMatchObject({
    coordinateSystem: 'EPSG:4326',
  });
  const probe = vi.spyOn(service, 'parse');
  await w.addSource('other', dataset);
  expect(probe).toHaveBeenCalledWith(dataset.crs);
  await replacement.dispose();
  await w.use(featuresPlugin).ready;
  expect(w.features.describe(layer).name).toBe(details.name);
});

it('selects an explicit coordinate backend at transform time and restores the built-in loader on disposal', async () => {
  const w = await createWorkspace({ crs: 'EPSG:3857' });
  onTestFinished(() => w.dispose());
  const project = vi.fn((xx: Float64Array, yy: Float64Array) => {
    xx[0] = 77;
    yy[0] = 99;
  });
  const transform = vi.fn(() => project);
  const provider = w.use(
    defineComponent({
      name: 'fixture.projection',
      provides: ['projection'],
      apply(ctx) {
        publish(ctx, 'projection', { createXYTransform: transform });
      },
    }),
  );
  await provider.ready;
  const point = { type: 'vector' as const, data: { type: 'Point', coordinates: [1, 2] } };
  const bounds = (sourceId: string) => w.getSource(sourceId)!.getBounds();
  await w.addSource('first', point);
  expect(transform).toHaveBeenCalledOnce();
  expect(project).toHaveBeenCalledOnce();
  expect(bounds('first')).toEqual([77, 99, 77, 99]);
  await provider.dispose();
  await w.addSource('second', point);
  expect(bounds('second')?.[0]).toBeCloseTo(111319.49079, 4);
  expect(transform).toHaveBeenCalledOnce();
});
