import { describe, it, expect, vi } from 'vitest';
import { CRSDefinitions } from '../../../src/domain/geo/crs/crs';
import { nodeLinksOf } from '../../../src/engine/query/spatial/incidence';
import { usageOf } from '../../../src/domain/data/arc-usage';
import type { FeatureRef, VertexRef } from '../../../src/domain/data/references';
import type { Authorize } from '../../../src/domain/source/access';
import { indexPlugin, createWorkspace } from '../../../src/runtime/presets/headless';
import { mutationPlugin, historyPlugin } from '../../../src/runtime/plugins/editing/mutation';

const area = (id: string, x: number) => ({
  type: 'vector' as const,
  id,
  data: {
    type: 'Feature',
    id: 7,
    properties: { name: id },
    geometry: {
      type: 'Polygon',
      coordinates: [
        [
          [x, 0],
          [x, 1],
          [x + 1, 1],
          [x + 1, 0],
          [x, 0],
        ],
      ],
    },
  },
});
const edge = {
  id: 'boundary',
  type: 'vector' as const,
  data: {
    type: 'Feature',
    id: 'a',
    properties: { label: 'axis' },
    geometry: {
      type: 'LineString',
      coordinates: [
        [1, 0],
        [1, 1],
      ],
    },
  },
};
async function setup(
  options: { authorize?: Authorize; readOnly?: boolean; history?: boolean } = {},
) {
  const w = await createWorkspace({
    authorize: options.authorize,
    plugins:
      options.history === false
        ? [indexPlugin, mutationPlugin]
        : [indexPlugin, mutationPlugin, historyPlugin],
  });
  await w.addSources([area('west', 0), area('east', 1), { ...edge, readOnly: options.readOnly }]);
  const layer = (sourceId: string) => ({
    sourceId,
    dataLayerId: w.getSource(sourceId)!.getLayers()[0].id,
  });
  const feature = (sourceId: string): FeatureRef => ({ ...layer(sourceId), featureId: 7 });
  const { catalog } = w.ctx.workspaceData;
  const dataset = catalog.state.layers.resolve('west').dataset;
  const slot = catalog.state.datasets.get(dataset.id)!;
  const arcs = dataset.arcs!;
  let node: VertexRef | undefined;
  for (let arcId = 0; arcId < arcs.nn.length; arcId++)
    for (const offset of [0, arcs.nn[arcId] - 1]) {
      const i = arcs.ii[arcId] + offset;
      if (arcs.xx[i] === 1 && arcs.yy[i] === 0)
        node = {
          arcId,
          offset,
          datasetId: dataset.id,
          topologyRevision: slot.topologyRevision,
          generation: slot.generation,
        };
    }
  if (!node) throw new Error('fixture missing its shared vertex');
  const target = node;
  const move = () =>
    w.mutation.apply({
      base: [w.mutation.snapshot(layer('west'))],
      changes: [{ type: 'vertex.move', target, coordinate: [1.25, 0] }],
    });
  const line = async () =>
    JSON.parse(new TextDecoder().decode(await w.sources.exportSource('boundary'))).features[0]
      .geometry.coordinates;
  return { w, layer, feature, catalog, dataset, move, line, target };
}
describe('one writer per workspace', () => {
  it('binds the very first attribute write to a native table before publication', async () => {
    const w = await createWorkspace({
      plugins: [mutationPlugin, historyPlugin],
      geoPackageWasmUrl: '/unused.gpkg.wasm',
    });
    try {
      const { stageGeoJSON } = await import('../../../src/engine/data/geojson');
      const { layers } = stageGeoJSON(
        { type: 'Point', coordinates: [1, 2] },
        {
          sourceId: 'foo',
          layerId: 'foo',
          name: 'foo',
        },
      );
      delete layers[0].data;
      await w.addSource('foo', {
        type: 'vector',
        format: 'native',
        crs: CRSDefinitions.WGS84,
        data: { kind: 'vector', id: 'n', name: 'n', layers, info: {} },
      });
      const catalog = w.ctx.workspaceData.catalog;
      const current = () => catalog.state.layers.resolve('foo').layer;
      expect(current().data).toBeUndefined();
      const target = { sourceId: 'foo', dataLayerId: current().id };
      await w.mutation.apply({
        base: [w.mutation.snapshot(target)],
        changes: [
          {
            type: 'field.add',
            target,
            field: { name: 'active', type: 'boolean', defaultValue: false },
          },
        ],
      });
      const { default: vendor } = await import('../../../src/integrations/mapshaper/vendor-esm');
      expect(current().data).toBeInstanceOf(vendor.internal.DataTable);
      expect(current().data?.getRecords()).toEqual([{ active: false }]);
      expect(await w.history.undoAsync()).toBe(true);
      expect(current().data).toBeUndefined();
      expect(await w.history.redoAsync()).toBe(true);
      expect(current().data).toBeInstanceOf(vendor.internal.DataTable);
    } finally {
      await w.dispose();
    }
  });
  it('keeps the topology indexes but binds them to live rows across an attribute edit, undo and redo', async () => {
    const { w, layer, catalog, dataset, feature } = await setup();
    try {
      const west = layer('west');
      const { default: vendor } = await import('../../../src/integrations/mapshaper/vendor-esm');
      const stats = w.indexes.prebuild(west, { topology: true });
      const usage = usageOf(dataset).base;
      const links = nodeLinksOf(dataset);
      const original = catalog.state.layers.resolve('west').layer;
      if (original.geometry_type !== 'polygon') throw new Error('Expected the west parcel');
      const arc = original.shapes.arcIds[0];
      const initialRows = original.data!.getRecords();
      expect(original.data).toBeInstanceOf(vendor.internal.DataTable);
      const check = (name: string) => {
        const current = catalog.state.layers.resolve('west').dataset;
        const live = catalog.state.layers.resolve('west').layer;
        expect(live.data).toBeInstanceOf(vendor.internal.DataTable);
        expect(live.data?.getRecordAt(0).name).toEqual(name);
        expect(initialRows[0].name).toBe('west');
        const counts = w.indexes.stats(west);
        expect([counts.nodeBytes, counts.usageBytes]).toEqual([stats.nodeBytes, stats.usageBytes]);
        expect(nodeLinksOf(current)).toBe(links);
        expect(usageOf(current).base).toBe(usage);
        const names: unknown[] = [];
        usageOf(current).forEachFeature(arc, (owner, row) => {
          if (owner.sourceId === 'west') names.push(owner.data?.getRecordAt(row).name);
        });
        expect(names).toEqual([name]);
      };
      const change = {
        type: 'attribute.update' as const,
        target: feature('west'),
        set: { name: 'West bank' },
      };
      await w.mutation.apply({ base: [w.mutation.snapshot(west)], changes: [change] });
      check('West bank');
      await w.history.undoAsync();
      check('west');
      await w.history.redoAsync();
      check('West bank');
    } finally {
      await w.dispose();
    }
  });
  it.each(['cold', 'partial', 'visible', 'grouped'])(
    'keeps a one-off %s node move local until a topology lookup',
    async (mode) => {
      const { w, layer, catalog, dataset, move, line, target } = await setup();
      try {
        const west = layer('west');
        const index = catalog.index(dataset);
        if (mode === 'partial') index.partition(dataset.layers[0]);
        if (mode === 'visible') for (const item of dataset.layers) index.search(item, [0, 0, 2, 1]);
        if (mode === 'grouped') index.searchArcs([1, 0, 1, 0]);
        expect(w.indexes.stats(west).nodeBytes).toBe(0);
        const commit = await move();
        if (!commit.changed) throw new Error('Expected a move');
        expect(new Set(commit.result.impact.sourceIds)).toEqual(
          new Set(['east', 'west', 'boundary']),
        );
        expect(await line()).toEqual([
          [1.25, 0],
          [1, 1],
        ]);
        expect(w.indexes.stats(west).nodeBytes).toBe(0);
        expect(w.topology.inspect(target).owners).toHaveLength(3);
        expect(w.indexes.stats(west).nodeBytes).toBeGreaterThan(0);
      } finally {
        await w.dispose();
      }
    },
  );
  it.each(['cold', 'visible', 'all', 'grouped'])(
    'does not build a global Arc index for one vertex move (%s)',
    async (mode) => {
      const { w, catalog, dataset, line, move, target } = await setup();
      try {
        const index = catalog.index(dataset);
        if (mode === 'visible') index.partition(dataset.layers[0]);
        if (mode === 'all') for (const layer of dataset.layers) index.search(layer, [0, 0, 2, 1]);
        if (mode === 'grouped') index.searchArcs([1, 0, 1, 0]);
        const before = index.stats();
        const links = nodeLinksOf(dataset);
        await move();
        expect(await line()).toContainEqual([1.25, 0]);
        expect(nodeLinksOf(index.dataset)).toBe(links);
        expect(index.stats().builds).toBe(before.builds);
        expect(index.stats().arcBytes).toBe(before.arcBytes);
        expect(w.topology.inspect(target).owners).toHaveLength(3);
        await w.history.undoAsync();
        expect(w.topology.inspect(target).coordinate).toEqual([1, 0]);
        await w.history.redoAsync();
        expect(w.topology.inspect(target).coordinate).toEqual([1.25, 0]);
      } finally {
        await w.dispose();
      }
    },
  );
  it('removes only the requested native layer, keeping other owners, dependents and undo consistent', async () => {
    const { w, catalog, layer } = await setup();
    try {
      const { dataset } = catalog.state.layers.resolve('west');
      await w.addSource('copy', { type: 'vector', format: 'native', data: dataset });
      await w.history.clear();
      const source = w.getSource('copy')!;
      const ids = source.getLayers().map((item) => item.id);
      const target = { sourceId: 'copy', dataLayerId: ids[0] };
      const drop = () =>
        w.mutation.apply({
          base: [w.mutation.snapshot(target)],
          changes: [{ type: 'layer.delete', target }],
        });
      const release = catalog.bind({
        references: (sourceId, dataLayerId) =>
          sourceId === 'copy' && dataLayerId === target.dataLayerId
            ? [{ instanceId: 'a', layerId: 'bound' }]
            : [],
        detach: vi.fn(),
      });
      await expect(drop()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
      expect(w.history.canUndo()).toBe(false);
      release();
      await drop();
      expect(source.getLayers().map((item) => item.id)).toEqual(ids.slice(1));
      expect(w.getSource('west')!.getLayers()).toHaveLength(1);
      await w.history.undoAsync();
      expect(source.getLayers().map((item) => item.id)).toEqual(ids);
      await w.history.redoAsync();
      expect(source.getLayers().map((item) => item.id)).toEqual(ids.slice(1));
      const last = layer('west');
      await expect(
        w.mutation.apply({
          base: [w.mutation.snapshot(last)],
          changes: [{ type: 'layer.delete', target: last }],
        }),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      expect(w.getSource('west')!.getLayers()).toHaveLength(1);
    } finally {
      await w.dispose();
    }
  });
  it('isolates transaction staging from observers, rolls back on a later failure, and emits one commit', async () => {
    const { w, feature } = await setup({ history: false });
    try {
      const west = feature('west'),
        east = feature('east');
      const listener = vi.fn();
      w.on('commit', listener);
      const change = { type: 'attribute.update' as const, target: west, set: { name: 'WEST' } };
      await expect(
        w.mutation.transaction(async (tx) => {
          await tx.stage(change);
          expect(tx.getProperties(west).name).toBe('WEST');
          expect(w.getProperties(west).name).toBe('west');
          await tx.stage({ ...change, target: { ...east, featureId: 'unknown' } });
        }),
      ).rejects.toThrow();
      expect(listener).not.toHaveBeenCalled();
      expect(w.getProperties(west).name).toBe('west');
      const token = w.sources.getVersion('east');
      await w.mutation.transaction(async (tx) => {
        await tx.stage(change);
        await tx.stage({ ...change, set: { name: 'final' } });
      });
      expect(w.getProperties(west).name).toBe('final');
      expect(listener).toHaveBeenCalledOnce();
      expect(w.sources.isCurrent(token)).toBe(true);
      expect(w.services.has('history')).toBe(false);
    } finally {
      await w.dispose();
    }
  });
  it('authorizes the full incidence set, updates all owners and keeps undo/redo revisions fresh', async () => {
    const policy = vi.fn<Authorize>(() => true);
    const { w, move, line, dataset, layer } = await setup({ authorize: policy });
    try {
      await w.history.clear();
      const original = await line();
      const before = w.mutation.snapshot(layer('west'));
      const versions = w.getSources().map((s) => w.sources.getVersion(s.id));
      const committed = await move();
      if (!committed.changed) throw new Error('expected a node change');
      expect(new Set(committed.result.impact.sourceIds)).toEqual(
        new Set(['west', 'east', 'boundary']),
      );
      expect(
        policy.mock.calls.some(
          ([request]) => request.action === 'edit' && request.sourceIds?.length === 3,
        ),
      ).toBe(true);
      expect(await line()).toEqual([
        [1.25, 0],
        [1, 1],
      ]);
      expect(dataset.arcs!.xx).not.toContain(1.25);
      expect(w.sources.isCurrent(versions)).toBe(false);
      expect(await w.history.undoAsync()).toBe(true);
      expect(await line()).toEqual(original);
      expect(w.mutation.snapshot(layer('west')).revision).toBe(before.revision + 2);
      expect(w.sources.isCurrent(versions)).toBe(false);
      expect(await w.history.redoAsync()).toBe(true);
      expect(await line()).toEqual([
        [1.25, 0],
        [1, 1],
      ]);
    } finally {
      await w.dispose();
    }
  });
  it.each(['hidden', 'readOnly', 'denied'] as const)(
    'fails closed for a %s third owner without disclosing IDs',
    async (mode) => {
      const { w, move, catalog } = await setup({
        readOnly: mode === 'readOnly',
        authorize: ({ action, sourceIds }) =>
          !sourceIds?.includes('boundary') ||
          !((action === 'read' && mode === 'hidden') || (action === 'edit' && mode === 'denied')),
      });
      try {
        const state = catalog.state;
        await expect(move()).rejects.toMatchObject({
          code: 'ACCESS_DENIED',
          message: expect.not.stringContaining('boundary'),
        });
        expect(catalog.state).toBe(state);
        expect(w.getSource('boundary') === undefined).toBe(mode === 'hidden');
      } finally {
        await w.dispose();
      }
    },
  );
  it('refuses stale snapshots and rolls back writes on competing transactions without moving the history head', async () => {
    const { w, feature, layer } = await setup();
    try {
      const before = w.mutation.snapshot(layer('west'));
      const change = {
        type: 'attribute.update' as const,
        target: feature('west'),
        set: { name: 'next' },
      };
      const left = w.mutation.begin();
      await left.stage(change);
      await w.mutation.apply({ base: [before], changes: [{ ...change, set: { name: 'newer' } }] });
      await expect(left.commit()).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
      await expect(w.mutation.apply({ base: [before], changes: [change] })).rejects.toMatchObject({
        code: 'VERSION_CONFLICT',
      });
      expect(w.getProperties(feature('west')).name).toBe('newer');
      expect(await w.history.undoAsync()).toBe(true);
      expect(w.getProperties(feature('west')).name).toBe('west');
    } finally {
      await w.dispose();
    }
  });
});
