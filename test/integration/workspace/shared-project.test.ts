// @vitest-environment jsdom
import { GeoTIFFReader } from '../../../src/integrations/geotiff/reader';
import { colorizeRasterTile } from '../../../src/domain/raster/colorize';
import { planRasterTile } from '../../../src/domain/raster/tile';
import { makeRasterFixture } from '../../utils/raster-fixture';
import { rasterPlugin, connectionPlugin } from '@mapseekai/emap/presets/headless';
import {
  createWorkspace,
  createEditor,
  createViewer,
  editorPreset,
  type Workspace,
  type WorkspaceOptions,
  type SourceEntry,
  type FeatureRef,
  type CommitResult,
} from '@mapseekai/emap';
import {
  archivePlugin,
  snapshotPlugin,
  mapSnapshotPlugin,
  persistencePlugin,
  MemoryAssetStore,
} from '@mapseekai/emap/persistence';
import { rasterDisplayPlugin } from '@mapseekai/emap/display';
import { mutationPlugin } from '@mapseekai/emap/presets/editor';
import { analysisPlugin } from '../../../src/runtime/plugins/analysis';
import { computePlugin } from '../../../src/runtime/plugins/compute';
import { invokeAgentTool } from '@mapseekai/emap/ai';
import {
  areas,
  line,
  districtFiles,
  elevationGrid,
  CRS,
  AREAS,
  EDGES,
  MIDPOINT,
  MOVED,
  BOUNDARY,
} from '../../fixtures/workspace/shared-project';
import { afterEach, expect, it, vi, onTestFinished } from 'vitest';

async function project(options: WorkspaceOptions = {}) {
  const workspace = await createWorkspace({
    preset: editorPreset,
    plugins: [rasterPlugin, connectionPlugin, archivePlugin, snapshotPlugin, persistencePlugin],
    crs: CRS,
    ...options,
  });
  onTestFinished(() => workspace.dispose());
  return workspace;
}

function pane(workspace: Workspace, instanceId: string) {
  const container = document.createElement('div');
  Object.defineProperties(container, { clientWidth: { value: 400 }, clientHeight: { value: 300 } });
  document.body.append(container);
  return { container, instanceId, workspace, plugins: [mapSnapshotPlugin], autoResize: false };
}

async function maps(workspace: Workspace) {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
  const canvas: { getContext(type: string): unknown } = HTMLCanvasElement.prototype;
  vi.spyOn(canvas, 'getContext').mockImplementation(() => ({
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
    resetTransform: vi.fn(),
    clearRect: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    arc: vi.fn(),
    setLineDash: vi.fn(),
  }));
  const left = await createEditor(pane(workspace, 'left'));
  onTestFinished(() => left.dispose());
  const right = await createViewer(pane(workspace, 'right'));
  onTestFinished(() => right.dispose());
  return { left, right };
}

function feature(workspace: Workspace, sourceId: string, featureId: string): FeatureRef {
  const layer = workspace.getSource(sourceId)?.getLayers()[0];
  if (!layer) throw new Error(`Missing layer for ${sourceId}`);
  return { sourceId, dataLayerId: layer.id, featureId };
}

async function districts(workspace: Workspace, edge: SourceEntry = line(EDGES, BOUNDARY, 'C')) {
  const plan = await workspace.sources.preflightSource({ entries: [areas(), edge] });
  if (plan.status !== 'ready') throw new Error(JSON.stringify(plan));
  expect(plan.plan.buildCount).toBe(1);
  await workspace.sources.confirmSource(plan.plan);
  const west = feature(workspace, AREAS, 'A');
  const east = feature(workspace, AREAS, 'B');
  const boundary = feature(workspace, EDGES, 'C');
  const arc = workspace.topology.parts(boundary)[0][0];
  const vertex = workspace.topology.vertex(arc, 1);
  expect(workspace.topology.inspect(vertex).owners).toEqual(
    expect.arrayContaining([west, east, boundary]),
  );
  return { west, east, boundary, vertex };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it('pins both sources across a concurrent edit, then restores two independent views in reverse order', async () => {
  const assets = new MemoryAssetStore();
  const workspace = await project({ assets });
  const { vertex, west, boundary } = await districts(workspace);
  const { left, right } = await maps(workspace);
  left.addLayer({ id: 'districts', source: AREAS, type: 'fill', paint: { 'fill-opacity': 0.3 } });
  right.addLayer({ id: 'outlines', source: EDGES, type: 'line', paint: { 'line-width': 3 } });
  left.jumpTo({ center: MIDPOINT, scale: 80 });
  right.jumpTo({ center: MIDPOINT, scale: 50 });
  const a = await left.snapshot.capture();
  const b = await right.snapshot.capture();
  const transaction = await assets.begin();
  const busy = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.spyOn(assets, 'begin').mockResolvedValueOnce({
    ...transaction,
    async write(key, bytes) {
      await transaction.write(key, bytes);
      busy.resolve();
      await resume.promise;
    },
  });
  const capture = workspace.snapshot.capture();
  await busy.promise;
  try {
    await left.mutation.apply({
      base: [left.features.snapshot(west)],
      changes: [{ type: 'vertex.move', target: vertex, coordinate: MOVED }],
    });
    expect(right.topology.inspect(vertex).coordinate).toEqual(MOVED);
  } finally {
    resume.resolve();
  }
  const frozen = await capture;
  expect(frozen.sources.filter((s) => s.pendingWriteBack)).toHaveLength(0);
  const live = await workspace.snapshot.capture();
  expect(live.sources.filter((s) => s.pendingWriteBack)).toHaveLength(2);
  const restored = await project({ assets });
  await restored.snapshot.restore(JSON.parse(JSON.stringify(frozen)));
  expect(restored.features.bounds(boundary)).toEqual([101, 30, 101, 32]);
  const views = await maps(restored);
  await views.right.snapshot.restore(b);
  await views.left.snapshot.restore(a);
  const projection = await views.right.snapshot.capture();
  expect(projection).toEqual(b);
  expect(await views.left.snapshot.capture()).toEqual(a);
  const change = await views.left.attributes.update(west, { name: 'newest' });
  expect(change.changed).toBe(true);
  const revision = restored.features.snapshot(west);
  const signal = { aborted: true, onAbort: () => () => {} };
  await expect(views.right.snapshot.restore(a, { signal })).rejects.toMatchObject({
    code: 'CANCELLED',
  });
  await expect(
    views.right.snapshot.restore({ ...a, layers: [{ id: 'bad', source: 'gone', type: 'fill' }] }),
  ).rejects.toThrow();
  expect(await views.right.snapshot.capture()).toEqual(projection);
  expect(await views.left.snapshot.capture()).toEqual(a);
  expect(restored.features.snapshot(west)).toEqual(revision);
  expect(views.left.canUndo()).toBe(true);
  await views.left.undoAsync();
  expect(views.right.getProperties(west).name).toBe('West');
});

it('moves one shared boundary for both maps and reopens each display against the default dataset', async () => {
  const assets = new MemoryAssetStore();
  const workspace = await project({ assets });
  const driver = districtFiles();
  driver.register(workspace);
  const file = { connectionId: 'files', resourceId: 'pipeline.geojson', mode: 'cached' } as const;
  const { west, east, boundary, vertex } = await districts(workspace, {
    id: EDGES,
    type: 'vector',
    sourceCrs: CRS,
    format: 'geojson',
    resources: [file],
  });
  const original = workspace.persistence.status(EDGES);
  expect(original).toMatchObject({
    pending: false,
    origin: { resources: [file] },
    target: { connectionId: 'files', resourceId: file.resourceId, externalRevision: 'v1' },
  });
  const { left, right } = await maps(workspace);
  left.addLayer({ id: 'districts', source: AREAS, type: 'fill' });
  right.addLayer({ id: 'outlines', source: AREAS, type: 'line' });
  right.addLayer({ id: 'boundary', source: EDGES, type: 'line' });
  left.jumpTo({ center: [101, 31], scale: 80 });
  right.jumpTo({ center: [101, 30], scale: 50 });
  const snapshot = left.features.snapshot(west);
  await workspace.history.clear();
  const commits: CommitResult[] = [];
  const viewerCommits: CommitResult[] = [];
  left.on('commit', (event) => {
    commits.push(event);
  });
  right.on('commit', (event) => {
    viewerCommits.push(event);
  });
  left.selection.set([west]);
  expect(left.selection.has(west)).toBe(true);
  expect(right.workspace.services.has('mutation')).toBe(false);
  vi.advanceTimersToNextFrame();
  const drag = left.editing.nearestVertex(left.project(...MIDPOINT));
  if (!drag) throw new Error('Left map did not pick a boundary vertex');
  expect(drag.vertex).toEqual(vertex);
  expect(right.queryRenderedFeatures(right.project(...MIDPOINT), 1)).toContainEqual(
    expect.objectContaining({ feature: boundary }),
  );
  await left.editing.beginVertex(drag);
  left.editing.preview(MOVED);
  expect(left.editing.previewing).toBe(true);
  vi.advanceTimersToNextFrame();
  expect(left.topology.inspect(vertex).coordinate).toEqual(MIDPOINT);
  expect(right.topology.inspect(vertex).coordinate).toEqual(MIDPOINT);
  expect(left.canUndo()).toBe(false);
  left.editing.cancel();
  expect(left.editing.previewing).toBe(false);
  expect(left.features.snapshot(west)).toEqual(snapshot);
  expect(commits).toEqual([]);
  await left.editing.beginVertex(drag);
  left.editing.preview(MOVED);
  await left.editing.finish();
  expect(commits).toHaveLength(1);
  expect(viewerCommits).toEqual(commits);
  expect(commits[0].impact.features).toEqual(expect.arrayContaining([west, east, boundary]));
  expect(right.topology.inspect(vertex).coordinate).toEqual(MOVED);
  expect(right.canUndo()).toBe(false);
  expect(left.canUndo()).toBe(true);
  expect(left.getCamera()).toEqual({ center: [101, 31], scale: 80 });
  expect(right.getCamera()).toEqual({ center: [101, 30], scale: 50 });
  vi.advanceTimersToNextFrame();
  expect(right.queryRenderedFeatures(right.project(...MIDPOINT), 1)).toEqual([]);
  expect(right.queryRenderedFeatures(right.project(...MOVED), 1)).toContainEqual(
    expect.objectContaining({ feature: boundary }),
  );
  expect(left.queryRenderedFeatures(left.project(101.1, 31), 1)).toContainEqual(
    expect.objectContaining({ feature: west }),
  );
  expect(await left.undoAsync()).toBe(true);
  expect(right.topology.inspect(vertex).coordinate).toEqual(MIDPOINT);
  expect(left.features.snapshot(west).revision).toBeGreaterThan(snapshot.revision);
  expect(left.canUndo()).toBe(false);
  expect(await left.redoAsync()).toBe(true);
  expect(right.topology.inspect(vertex).coordinate).toEqual(MOVED);
  expect(workspace.persistence.status(AREAS).pending).toBe(true);
  expect(workspace.persistence.status(EDGES).pending).toBe(true);
  await right.setDisplayCRS('EPSG:3857');
  expect(right.getDisplayCRS().coordinateSystem).toBe('EPSG:3857');
  expect(left.getDisplayCRS().coordinateSystem).toBe('EPSG:4490');
  expect(workspace.features.get(west, { geometry: true }).geometry).toMatchObject({
    coordinates: [expect.arrayContaining([MOVED])],
  });
  expect(workspace.features.get(east, { geometry: true }).geometry).toMatchObject({
    coordinates: [expect.arrayContaining([MOVED])],
  });
  const d1 = workspace.features.snapshot(west).datasetId;
  await workspace.addSource('historic', areas(), { target: 'new', sourceCrs: CRS });
  const historic = feature(workspace, 'historic', 'A');
  const d2 = workspace.features.snapshot(historic).datasetId;
  expect(d2).not.toBe(d1);
  expect(workspace.persistence.status('historic').pending).toBe(false);
  await workspace.history.clear();
  const removal = await left.sources.preflightRemoveSource(AREAS);
  expect(removal.visibleReferences).toEqual([{ instanceId: 'left', layerId: 'districts' }]);
  await expect(
    left.sources.confirmRemoveSource(removal, { detachLayers: true }),
  ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(left.getLayer('districts')?.source).toBe(AREAS);
  expect(right.getLayer('outlines')?.source).toBe(AREAS);
  const historicGeometry = workspace.features.get(historic, { geometry: true }).geometry;
  const oldVersion = workspace.sources.getVersion(AREAS);
  const oldSnapshot = workspace.features.snapshot(west);
  const oldPlan = await workspace.sources.preflightSource({
    entry: line(
      'outdated',
      [
        [100, 30],
        [102, 32],
      ],
      'old',
    ),
  });
  if (oldPlan.status !== 'ready') throw new Error('Expected a pending source plan');
  const [archive, first, second] = await Promise.all([
    workspace.snapshot.capture(),
    left.snapshot.capture(),
    right.snapshot.capture(),
  ]);
  expect(archive.defaultDatasets['EPSG:4490']).toBe(d1);
  expect(archive.datasets).toHaveLength(2);
  expect(
    archive.sources
      .filter((s) => s.pendingWriteBack)
      .map((s) => s.id)
      .sort(),
  ).toEqual([AREAS, EDGES]);
  await left.dispose();
  expect(right.topology.inspect(vertex).coordinate).toEqual(MOVED);
  await right.dispose();
  await workspace.dispose();

  const reopened = await project({ assets });
  const reversed = archive.datasets.toReversed();
  expect(reversed.map(({ id }) => id)).toEqual([d2, d1]);
  await reopened.snapshot.restore({ ...archive, datasets: reversed });
  expect(reopened.persistence.status(EDGES)).toMatchObject({
    origin: original.origin,
    target: original.target,
    pending: true,
  });
  expect(reopened.sources.isCurrent(oldVersion)).toBe(false);
  await expect(reopened.sources.confirmSource(oldPlan.plan)).rejects.toMatchObject({
    code: 'STALE_REFERENCE',
  });
  expect(reopened.hasSource('outdated')).toBe(false);
  expect(() => reopened.features.get(west, { snapshot: oldSnapshot })).toThrowError(
    expect.objectContaining({ code: 'STALE_REFERENCE' }),
  );
  expect(reopened.persistence.status(EDGES).pending).toBe(true);
  expect(reopened.persistence.status(AREAS).pending).toBe(true);
  expect(reopened.persistence.status('historic').pending).toBe(false);
  const views = await maps(reopened);
  await views.right.snapshot.restore(second);
  await views.left.snapshot.restore(first);
  expect(await views.left.snapshot.capture()).toEqual(first);
  expect(await views.right.snapshot.capture()).toEqual(second);
  expect(views.left.selection.getAll()).toEqual([]);
  expect(views.left.getDisplayCRS().coordinateSystem).toBe('EPSG:4490');
  expect(views.right.getDisplayCRS().coordinateSystem).toBe('EPSG:3857');
  expect(views.left.getLayer('districts')?.source).toBe(AREAS);
  expect(views.right.getLayer('boundary')?.source).toBe(EDGES);
  const beforeRoad = reopened.features.describe(west).snapshot;
  const beforeHistory = reopened.features.describe(historic).snapshot;
  await reopened.addSource(
    'roads',
    line(
      'roads',
      [
        [100, 30],
        [102, 32],
      ],
      'road',
    ),
    { target: 'auto', sourceCrs: CRS },
  );
  expect(reopened.features.snapshot(feature(reopened, 'roads', 'road')).datasetId).toBe(d1);
  expect(reopened.features.describe(west).snapshot.topologyRevision).toBeGreaterThan(
    beforeRoad.topologyRevision,
  );
  expect(reopened.features.describe(historic).snapshot).toEqual(beforeHistory);
  expect(reopened.features.get(historic, { geometry: true }).geometry).toEqual(historicGeometry);
  expect(views.right.features.get(boundary, { geometry: true }).geometry).toMatchObject({
    coordinates: expect.arrayContaining([MOVED]),
  });
  expect(await views.left.snapshot.capture()).toEqual(first);
  expect(await views.right.snapshot.capture()).toEqual(second);
  expect(reopened.persistence.status('historic').pending).toBe(false);
  expect(reopened.persistence.status(EDGES).pending).toBe(true);
  expect(reopened.persistence.status(AREAS).pending).toBe(true);
  expect(driver.saved.size).toBe(0);
  driver.register(reopened);
  await expect(reopened.persistence.save(EDGES)).resolves.toMatchObject({
    resourceId: file.resourceId,
    externalRevision: 'v2',
  });
  expect(JSON.parse(new TextDecoder().decode(driver.saved.get(file.resourceId)))).toMatchObject({
    features: [
      { id: 'C', geometry: { type: 'LineString', coordinates: [[101, 30], MOVED, [101, 32]] } },
    ],
  });
  expect(reopened.persistence.status(EDGES).pending).toBe(false);
  expect(reopened.persistence.status(AREAS).pending).toBe(true);
  expect(reopened.features.describe(historic).snapshot).toEqual(beforeHistory);
});

it.each(['read-only', 'edit denied', 'unreadable'] as const)(
  'rejects a boundary move atomically when its line is %s',
  async (mode) => {
    let restricted = false;
    const workspace = await project({
      authorize: ({ action, instanceId, sourceIds }) => {
        if (!restricted || instanceId !== 'left' || !sourceIds?.includes(EDGES)) return true;
        if (mode === 'unreadable') return false;
        return mode !== 'edit denied' || action !== 'edit';
      },
    });
    const { west, east, boundary, vertex } = await districts(workspace, {
      ...line(EDGES, BOUNDARY, 'C'),
      readOnly: mode === 'read-only',
    });
    const { left, right } = await maps(workspace);
    left.addLayer({ id: 'readable-districts', source: AREAS, type: 'fill' });
    const snapshot = left.features.snapshot(west);
    const draft = {
      feature: west,
      vertex,
      snapshot,
      coordinate: MIDPOINT,
      displayCrs: left.getDisplayCRS(),
    };
    await workspace.history.clear();
    const commits: CommitResult[] = [];
    left.on('commit', (event) => {
      commits.push(event);
    });
    const held = left.getSource(EDGES);
    expect(held?.getLayers()).toHaveLength(1);
    restricted = true;
    await workspace.invalidateAccess();
    if (mode === 'unreadable') {
      const save = left.workspace.services.require('persistence');
      await expect(save.save(EDGES)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      await expect(save.exportCopy(EDGES)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      expect(() => save.status(EDGES)).toThrowError(
        expect.objectContaining({ code: 'ACCESS_DENIED' }),
      );
      await workspace.use(computePlugin).ready;
      await workspace.use(analysisPlugin).ready;
      const approve = vi.fn(() => true);
      await expect(
        invokeAgentTool(
          left.operations,
          {
            id: 'features.range',
            version: 1,
            input: {
              layer: { sourceId: EDGES, dataLayerId: boundary.dataLayerId },
              bounds: [99, 29, 103, 34],
            },
          },
          { authorize: approve },
        ),
      ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      const denied = await invokeAgentTool(
        left.operations,
        {
          id: 'layers.rename',
          version: 1,
          input: { layer: { sourceId: EDGES, dataLayerId: boundary.dataLayerId }, name: 'blocked' },
        },
        { authorize: approve },
      ).catch((error: unknown) => error);
      expect(denied).toMatchObject({ code: 'ACCESS_DENIED' });
      expect(JSON.stringify(denied)).not.toContain(EDGES);
      expect(JSON.stringify(denied)).not.toContain(boundary.dataLayerId);
      expect(approve).not.toHaveBeenCalled();
      expect(left.getSource(EDGES)).toBeUndefined();
      expect(() => held?.getLayers()).toThrowError(
        expect.objectContaining({ code: 'ACCESS_DENIED' }),
      );
      expect(() => left.topology.inspect(vertex)).toThrowError(
        expect.objectContaining({ code: 'ACCESS_DENIED' }),
      );
      await expect(left.sources.exportSource(EDGES)).rejects.toMatchObject({
        code: 'ACCESS_DENIED',
      });
      const exported = new TextDecoder().decode(await left.sources.exportSource(AREAS));
      expect(JSON.parse(exported)).toMatchObject({ features: [{ id: 'A' }, { id: 'B' }] });
      expect(exported).not.toContain(EDGES);
    }
    await expect(left.editing.beginVertex(draft)).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
      message: expect.not.stringContaining(EDGES),
    });
    expect(left.editing.previewing).toBe(false);
    await expect(
      left.mutation.apply({
        base: [snapshot],
        changes: [{ type: 'vertex.move', target: vertex, coordinate: MOVED }],
      }),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(right.features.snapshot(west)).toEqual(snapshot);
    expect(right.topology.inspect(vertex).coordinate).toEqual(MIDPOINT);
    expect(left.canUndo()).toBe(false);
    expect(commits).toEqual([]);
    expect(workspace.persistence.status(AREAS).pending).toBe(false);
    expect(workspace.persistence.status(EDGES).pending).toBe(false);
    if (mode === 'read-only') {
      const eastGeometry = right.features.get(east, { geometry: true }).geometry;
      const lineGeometry = right.features.get(boundary, { geometry: true }).geometry;
      await left.mutation.apply({
        base: [snapshot],
        changes: [{ type: 'feature.translate', target: west, ids: ['A'], delta: [-0.5, 0] }],
      });
      expect(right.features.bounds(west)).toEqual([99.5, 30, 100.5, 32]);
      expect(right.features.get(east, { geometry: true }).geometry).toEqual(eastGeometry);
      expect(right.features.get(boundary, { geometry: true }).geometry).toEqual(lineGeometry);
      expect(workspace.persistence.status(EDGES).pending).toBe(false);
      expect(await left.undoAsync()).toBe(true);
      expect(right.features.bounds(west)).toEqual([100, 30, 101, 32]);
      const shared = right.topology.parts(boundary)[0][0];
      expect(right.topology.owners(shared)).toEqual(expect.arrayContaining([west, east, boundary]));
    }
    if (mode === 'unreadable') {
      await workspace.mutation.apply({
        base: [snapshot],
        changes: [{ type: 'vertex.move', target: vertex, coordinate: MOVED }],
      });
      expect(left.canUndo()).toBe(false);
      expect(workspace.history.canUndo()).toBe(true);
      expect(await left.history.peek('undo')).toBeUndefined();
      expect(await workspace.history.peek('undo')).toBeDefined();
      expect(commits).toHaveLength(1);
      expect(commits[0].impact.sourceIds).toEqual([AREAS]);
      expect(JSON.stringify(commits)).not.toContain(EDGES);
      expect(JSON.stringify(commits)).not.toContain(boundary.dataLayerId);
      expect(await left.undoAsync()).toBe(false);
      expect(left.canRedo()).toBe(false);
      expect(commits).toHaveLength(1);
      expect(right.topology.inspect(vertex).coordinate).toEqual(MOVED);
    }
  },
);

it('retains linked and cached layer identities through disconnection, conflict, rebind and save', async () => {
  const assets = new MemoryAssetStore();
  const workspace = await project({ assets });
  const { register, close, rollback, saved, changeRevision } = districtFiles();
  register(workspace);
  await workspace.addSources(
    (['linked', 'cached'] as const).map((mode) => ({
      id: mode,
      type: 'vector',
      format: 'geojson',
      target: 'new',
      crs: CRS,
      resources: [{ connectionId: 'files', resourceId: mode, mode }],
    })),
  );
  const linked = feature(workspace, 'linked', 'C');
  const cached = feature(workspace, 'cached', 'C');
  const geometry = workspace.features.get(linked, { geometry: true }).geometry;
  const archive = await workspace.snapshot.capture();
  await workspace.dispose();
  expect(close).toHaveBeenCalledOnce();

  const offline = await project({ assets });
  await offline.snapshot.restore(archive);
  expect(offline.getSource('linked')?.status).toBe('unavailable');
  expect(offline.getSource('cached')?.status).toBe('ready');
  expect(offline.features.get(cached, { geometry: true }).geometry).toEqual(geometry);
  register(offline);
  await offline.persistence.refresh('linked');
  expect(offline.getSource('linked')?.status).toBe('ready');
  expect(offline.features.get(linked, { geometry: true }).geometry).toEqual(geometry);
  await offline.history.clear();
  await offline.attributes.update(linked, { name: 'new name' });
  changeRevision('remote');
  await expect(offline.persistence.save('linked')).rejects.toMatchObject({
    code: 'VERSION_CONFLICT',
  });
  expect(rollback).toHaveBeenCalledOnce();
  expect(saved.size).toBe(0);
  expect(offline.persistence.status('linked').pending).toBe(true);
  expect(offline.getProperties(linked).name).toBe('new name');
  changeRevision('v1');
  await expect(offline.persistence.save('linked')).resolves.toMatchObject({
    externalRevision: 'v2',
  });
  expect(JSON.parse(new TextDecoder().decode(saved.get('linked')))).toMatchObject({
    features: [{ id: 'C', properties: { name: 'new name' } }],
  });
  expect(saved.has('cached')).toBe(false);
  expect(offline.persistence.status('linked').pending).toBe(false);
  expect(offline.persistence.status('cached').pending).toBe(false);
  await offline.dispose();
  expect(close).toHaveBeenCalledTimes(2);
});

it.each([0, null, Number.NaN])(
  'keeps a read-only raster with noData %s across restore and isolates sample windows',
  async (noData) => {
    const assets = new MemoryAssetStore();
    const { pixels, register } = elevationGrid(noData);
    const workspace = await project({ assets, preset: undefined });
    expect(workspace.services.has('mutation')).toBe(false);
    register(workspace);
    await workspace.addSource('grid', {
      type: 'raster',
      resources: [{ connectionId: 'imagery', resourceId: 'dem', mode: 'linked' }],
    });
    const query = { level: 0, window: [0, 0, 2, 1] as const, samples: [0] };
    const id = workspace.rasters.describe('grid').id;
    expect(id).not.toBe('grid');
    expect(id).not.toBe(workspace.sources.getVersion('grid').generation);
    const data = await workspace.rasters.readWindow('grid', query);
    data.data[0][1] = 99;
    const archive = await workspace.snapshot.capture();
    await workspace.dispose();
    const reopened = await project({ assets });
    register(reopened);
    await reopened.snapshot.restore(archive);
    const { left, right } = await maps(reopened);
    expect(right.services.has('editing')).toBe(false);
    for (const map of [left, right]) {
      if (!map.services.has('raster')) await map.use(rasterDisplayPlugin).ready;
      map.addLayer({ type: 'raster', source: 'grid', id: 'height' });
    }
    const version = reopened.sources.getVersion('grid');
    await reopened.use(computePlugin).ready;
    await reopened.use(analysisPlugin).ready;
    left.raster.setStyle('height', { opacity: 0.4, bands: [0], stretch: 'minmax' });
    right.raster.setStyle('height', { opacity: 0.7, bands: [0], stretch: 'none' });
    const scene = await left.snapshot.capture();
    expect(scene.layers[0]).toMatchObject({ paint: { opacity: 0.4, stretch: 'minmax' } });
    await right.setDisplayCRS('EPSG:3857');
    expect(right.getDisplayCRS().coordinateSystem).toEqual('EPSG:3857');
    expect(left.getDisplayCRS().coordinateSystem).toBe('EPSG:4490');
    expect(right.getLayer('height')).toMatchObject({ paint: { opacity: 0.7, stretch: 'none' } });
    left.raster.setStyle('height', { opacity: 0.1 });
    await left.snapshot.restore(scene);
    expect(left.getLayer('height')).toMatchObject({ paint: { opacity: 0.4, stretch: 'minmax' } });
    expect(right.getLayer('height')).toMatchObject({ paint: { opacity: 0.7, stretch: 'none' } });
    const metadata = reopened.rasters.describe('grid');
    expect(metadata.id).toBe(id);
    expect(archive.datasets).toMatchObject([{ kind: 'raster', id, sourceId: 'grid' }]);
    expect((await reopened.snapshot.capture()).datasets).toEqual(archive.datasets);
    expect(metadata).toMatchObject({
      readOnly: true,
      bands: [{ noData }],
      origin: [100, 31],
      resolution: [1, -1],
    });
    expect(await left.can('edit', { source: 'grid' })).toBe(false);
    await reopened.history.clear();
    const commits = vi.fn();
    reopened.on('commit', commits);
    const request = {
      id: 'layers.rename',
      version: 1,
      input: { layer: { sourceId: 'grid', dataLayerId: metadata.id }, name: 'writable' },
    };
    await expect(left.operations.submit(request).result).rejects.toMatchObject({
      code: 'READ_ONLY_DATASET',
    });
    const authorize = vi.fn(() => true);
    await expect(invokeAgentTool(left.operations, request, { authorize })).rejects.toMatchObject({
      code: 'READ_ONLY_DATASET',
    });
    expect(authorize).not.toHaveBeenCalled();
    for (const operation of [
      () => reopened.persistence.save('grid'),
      () =>
        reopened.persistence.saveAs('grid', { connectionId: 'imagery', resourceId: 'retarget' }),
      () => reopened.persistence.exportCopy('grid'),
    ])
      await expect(operation()).rejects.toMatchObject({ code: 'READ_ONLY_DATASET' });

    await expect(
      left.mutation.apply({
        base: [],
        changes: [{ type: 'layer.delete', target: { sourceId: 'grid', dataLayerId: metadata.id } }],
      }),
    ).rejects.toMatchObject({ code: 'READ_ONLY_DATASET' });
    expect(reopened.sources.getVersion('grid')).toEqual(version);
    expect(reopened.rasters.describe('grid')).toEqual(metadata);
    expect(commits).not.toHaveBeenCalled();
    expect(left.canUndo()).toBe(false);
    expect((await right.rasters.readWindow('grid', query)).data[0]).toEqual(Uint8Array.of(0, 7));
    await left.dispose();
    await expect(reopened.connections.close('imagery')).rejects.toMatchObject({
      code: 'RESOURCE_IN_USE',
    });
    expect((await right.rasters.readWindow('grid', query)).data[0]).toEqual(Uint8Array.of(0, 7));
    expect(pixels).toEqual(Uint8Array.of(0, 7));
    await right.dispose();
    await reopened.removeSource('grid');
    await expect(reopened.connections.close('imagery')).resolves.toBeUndefined();
  },
);

it('publishes no partial batch when its explicit same-CRS target disappears after preflight', async () => {
  const workspace = await project({
    preset: undefined,
    plugins: [connectionPlugin, mutationPlugin],
  });
  expect(workspace.connections.configurations()).toEqual([]);
  await workspace.addSource(AREAS, areas(), { sourceCrs: CRS });
  await workspace.addSource('historic', areas(), { sourceCrs: CRS, target: 'new' });
  const before = workspace.features.snapshot(feature(workspace, AREAS, 'A'));
  expect(workspace.services.has('history')).toBe(false);
  const ready = await workspace.sources.preflightSource({
    entries: [
      line(
        'roads',
        [
          [101, 30],
          [102, 31],
        ],
        'R',
      ),
      { ...line('archive-line', BOUNDARY, 'old'), target: { source: 'historic' } },
    ],
  });
  if (ready.status !== 'ready')
    throw new Error('Expected both targets to resolve during preflight');
  await workspace.removeSource('historic');
  const commits = vi.fn();
  workspace.on('commit', commits);
  await expect(workspace.sources.confirmSource(ready.plan)).rejects.toMatchObject({
    code: 'VERSION_CONFLICT',
  });
  expect(commits).not.toHaveBeenCalled();
  expect(workspace.getSources().map((source) => source.id)).toEqual([AREAS]);
  expect(workspace.features.snapshot(feature(workspace, AREAS, 'A'))).toEqual(before);
  const west = feature(workspace, AREAS, 'A');
  await workspace.attributes.update(west, { name: 'West revised' });
  expect(workspace.getProperties(west).name).toBe('West revised');
  expect(commits).toHaveBeenCalledOnce();
  await workspace.addSource('last', line('last', BOUNDARY, 'C'), { sourceCrs: CRS });
  expect(workspace.features.snapshot(feature(workspace, 'last', 'C')).datasetId).toBe(
    before.datasetId,
  );
});

it('discards a delayed edit authorization when access to the boundary changes', async () => {
  const entered = Promise.withResolvers<void>();
  const decision = Promise.withResolvers<boolean>();
  let revoked = false;
  const workspace = await project({
    authorize: ({ action, instanceId, sourceIds }) => {
      if (instanceId !== 'left' || !sourceIds?.includes(EDGES)) return true;
      if (revoked) return false;
      if (action === 'edit') {
        entered.resolve();
        return decision.promise;
      }
      return true;
    },
  });
  const { west, vertex } = await districts(workspace);
  const { left, right } = await maps(workspace);
  await workspace.history.clear();
  const snapshot = left.features.snapshot(west);
  const pending = left.editing.beginVertex({
    displayCrs: left.getDisplayCRS(),
    feature: west,
    vertex,
    snapshot,
    coordinate: MIDPOINT,
  });
  const rejected = expect(pending).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await entered.promise;
  left.editing.preview(MOVED);
  revoked = true;
  await workspace.invalidateAccess();
  decision.resolve(true);
  await rejected;
  expect(left.editing.previewing).toBe(false);
  expect(left.canUndo()).toBe(false);
  expect(right.topology.inspect(vertex).coordinate).toEqual(MIDPOINT);
  expect(right.features.snapshot(west)).toEqual(snapshot);
});

it('requires a new removal plan if another map starts displaying the source', async () => {
  const workspace = await project();
  await districts(workspace);
  const { left, right } = await maps(workspace);
  left.addLayer({ id: 'districts', source: AREAS, type: 'fill' });
  await workspace.history.clear();
  const before = workspace.sources.getVersion(AREAS);
  const plan = await workspace.sources.preflightRemoveSource(AREAS);
  right.addLayer({ id: 'outlines', source: AREAS, type: 'line' });
  const commits = vi.fn();
  workspace.on('commit', commits);
  await expect(
    workspace.sources.confirmRemoveSource(plan, { detachLayers: true }),
  ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect(workspace.sources.getVersion(AREAS)).toEqual(before);
  expect(workspace.history.canUndo()).toBe(false);
  expect(commits).not.toHaveBeenCalled();
  expect(left.getLayer('districts')?.source).toBe(AREAS);
  expect(right.getLayer('outlines')?.source).toBe(AREAS);
  const updated = await workspace.sources.preflightRemoveSource(AREAS);
  expect(updated.visibleReferences).toHaveLength(2);
  await workspace.sources.confirmRemoveSource(updated, { detachLayers: true });
  expect(left.getLayers()).toEqual([]);
  expect(right.getLayers()).toEqual([]);
  expect(workspace.hasSource(AREAS)).toBe(false);
  expect(right.hasSource(EDGES)).toBe(true);
  expect(commits).toHaveBeenCalledOnce();
});

it('round trips an independent raster ID and rejects changed band metadata before publication', async () => {
  const assets = new MemoryAssetStore();
  const { register, provider } = elevationGrid(0);
  const statistics = { min: 7, max: 7, p02: 7, p98: 7, count: 1, approximate: false };
  Object.assign(provider.metadata, { statistics: [statistics], palette: Array(768).fill(0) });
  const original = await project({ assets });
  register(original);
  await original.addSource('grid', {
    type: 'raster',
    resources: [{ connectionId: 'imagery', resourceId: 'dem', mode: 'linked' }],
  });
  const manifest = await original.snapshot.capture();
  const dataset = manifest.datasets[0];
  if (dataset.kind !== 'raster') throw new Error('Expected a raster');
  const id = crypto.randomUUID();
  const saved = { ...dataset, id };
  const archive = { ...manifest, datasets: [saved] };
  await original.dispose();
  const reopened = await project({ assets });
  register(reopened);
  await reopened.snapshot.restore(archive);
  expect(reopened.rasters.describe('grid')).toMatchObject({ id, bands: [{ statistics }] });
  expect((await reopened.snapshot.capture()).datasets).toEqual([saved]);
  await reopened.dispose();
  const alias = await project({ assets });
  register(alias);
  await expect(
    alias.snapshot.restore({ ...manifest, datasets: [{ ...saved, id: saved.sourceId }] }),
  ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  expect(alias.getSources()).toEqual([]);
  await alias.dispose();
  const { asset } = saved;
  if (asset.kind !== 'resource') throw new Error('Expected linked raster');
  for (const patch of [
    { kind: 'unknown' },
    { format: 'raster.v2' },
    { locator: undefined },
    ...[
      { externalRevision: 'obsolete' },
      { externalRevision: '' },
      { resourceId: 'other' },
      { connectionId: 'other' },
      { mode: 'cached' },
    ].map((changes) => ({ locator: { ...asset.locator, ...changes } })),
  ]) {
    const invalid = await project({ assets });
    register(invalid);
    const corrupt = structuredClone(archive);
    Object.assign(corrupt.datasets[0].asset, patch);
    const committed = vi.fn();
    invalid.on('commit', committed);
    await expect(invalid.snapshot.restore(corrupt)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    expect(invalid.getSources()).toEqual([]);
    expect(committed).not.toHaveBeenCalled();
    await invalid.dispose();
  }
  const [band] = saved.metadata.bands;
  const malformed = await project({ assets });
  await expect(
    malformed.snapshot.restore({
      ...manifest,
      datasets: [
        {
          ...saved,
          metadata: {
            ...saved.metadata,
            bands: [{ ...band, statistics: { ...statistics, count: -1 } }],
          },
        },
      ],
    }),
  ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  expect(malformed.getSources()).toEqual([]);
  await malformed.dispose();
  for (const patch of [
    { bands: [{ ...band, statistics: { ...statistics, count: 2 } }] },
    { bands: [{ ...band, mask: 0 }] },
    { alphaBand: 0 },
    { bands: [{ ...band, noData: { kind: 'nan' as const } }] },
    { palette: Array(768).fill(1) },
  ]) {
    const invalid = await project({ assets });
    register(invalid);
    await expect(
      invalid.snapshot.restore({
        ...manifest,
        datasets: [{ ...saved, metadata: { ...saved.metadata, ...patch } }],
      }),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(invalid.getSources()).toEqual([]);
    await invalid.dispose();
  }
});

it.each([undefined, 0, Number.NaN])(
  'preserves actual TIFF coverage and sampled statistics with NoData %s',
  async (noData) => {
    const bytes = makeRasterFixture({
      width: 8,
      height: 8,
      bits: 32,
      sampleFormat: 3,
      bands: 1,
      noData,
      pixelValue: (x, y) => (y === 0 && x === 0 ? (noData ?? 0) : 7),
    });
    const assets = new MemoryAssetStore();
    const { register } = elevationGrid(null);
    const open = async (w: Workspace) => {
      const reader = await GeoTIFFReader.open(new File([bytes], 'dem.tif'));
      onTestFinished(() => reader.dispose());
      register(w, reader);
      return reader;
    };
    const coverage = async (w: Workspace, reader: GeoTIFFReader) => {
      const info = w.rasters.describe('grid');
      const [band] = info.bands;
      expect(band.noData).toBe(noData ?? null);
      expect(band.statistics?.count).toBe(noData === undefined ? 64 : 63);
      const metadata = { ...reader.metadata, noData: band.noData };
      const plan = planRasterTile(metadata, info.bounds, (x, y) => [x, y], {}, 8);
      if (!plan) throw new Error('Expected visible grid');
      const samples = await w.rasters.readWindow('grid', plan.request);
      const rgba = colorizeRasterTile(metadata, plan, samples);
      const mask = rgba.filter((_, index) => index % 4 === 3);
      expect(mask[0]).toBe(noData === undefined ? 255 : 0);
      expect(mask.slice(1)).toEqual(new Uint8ClampedArray(63).fill(255));
      return { mask, info };
    };
    const original = await project({ assets });
    const before = await open(original);
    await original.addSource('grid', {
      type: 'raster',
      resources: [{ connectionId: 'imagery', resourceId: 'dem', mode: 'linked' }],
    });
    const expected = await coverage(original, before);
    const manifest = await original.snapshot.capture();
    await original.dispose();
    const restored = await project({ assets });
    const after = await open(restored);
    await restored.snapshot.restore(JSON.parse(JSON.stringify(manifest)));
    expect(await coverage(restored, after)).toEqual(expected);
    await restored.dispose();
  },
);
