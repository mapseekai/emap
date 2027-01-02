import {
  createWorkspace,
  connectionPlugin,
  rasterPlugin,
  createCRSService,
  CRSDefinitions,
  EmapError,
} from '@mapseekai/emap/presets/headless';
import { createEditor, editorPreset, selectionPlugin } from '@mapseekai/emap/presets/editor';
import { createViewer } from '@mapseekai/emap/presets/viewer';
import {
  archivePlugin,
  snapshotPlugin,
  mapSnapshotPlugin,
  persistencePlugin,
  MemoryAssetStore,
} from '@mapseekai/emap/persistence';
import { linkMapsPlugin, measurePlugin, rasterDisplayPlugin } from '@mapseekai/emap/display';

import { elevationGrid } from '../workspace/elevation-grid.mjs';

const CRS = CRSDefinitions.CGCS2000;
const AREAS = 'areas-src';
const EDGES = 'edges-src';
const MIDPOINT = [101, 31];
const MOVED = [101.25, 31];
const BOUNDARY = [[101, 30], MIDPOINT, [101, 32]];

function areas() {
  return {
    id: AREAS,
    type: 'vector',
    format: 'geojson',
    sourceCrs: CRS,
    data: {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          id: 'A',
          properties: { name: 'West' },
          geometry: {
            type: 'Polygon',
            coordinates: [[[100, 30], [100, 32], ...BOUNDARY.toReversed(), [100, 30]]],
          },
        },
        {
          type: 'Feature',
          id: 'B',
          properties: { name: 'East' },
          geometry: {
            type: 'Polygon',
            coordinates: [[...BOUNDARY, [102, 32], [102, 30], [101, 30]]],
          },
        },
      ],
    },
  };
}

function line(id, coordinates, featureId) {
  return {
    id,
    type: 'vector',
    format: 'geojson',
    sourceCrs: CRS,
    data: {
      type: 'Feature',
      id: featureId,
      properties: { name: id, diameter: 80 },
      geometry: { type: 'LineString', coordinates },
    },
  };
}

function check(ok, what) {
  if (!ok) throw new Error('MAP-590: ' + what);
}

function same(actual, expected, what) {
  check(JSON.stringify(actual) === JSON.stringify(expected), what);
}

async function blocked(action, code) {
  try {
    await action();
  } catch (error) {
    if (error.code !== code) throw error;
    return error;
  }
  throw new Error('Expected SDK rejection ' + code);
}

function reference(workspace, sourceId, featureId) {
  const layer = workspace.getSource(sourceId)?.getLayers()[0];
  check(layer, 'the host has no readable native layer for ' + sourceId);
  return { sourceId, dataLayerId: layer.id, featureId };
}

function geometry(view, ref) {
  return view.features.get(ref, { geometry: true }).geometry;
}

function hit(map, xy, ref) {
  return map
    .queryRenderedFeatures(map.project(...xy), 1)
    .some(
      (pick) =>
        pick.kind === 'vector' &&
        pick.feature.sourceId === ref.sourceId &&
        pick.feature.dataLayerId === ref.dataLayerId &&
        pick.feature.featureId === ref.featureId,
    );
}

function paint(map) {
  return new Promise((resolve, reject) => {
    const off = map.once('render', () => {
      clearTimeout(timer);
      resolve();
    });
    const timer = setTimeout(() => {
      off();
      reject(new Error('No published frame for ' + map.instanceId));
    }, 5000);
    map.rendering.requestRender();
  });
}

async function settleDisplay(map) {
  const deadline = performance.now() + 5000;
  do {
    await paint(map);
    if (!map.rendering.stats().pending) return;
  } while (performance.now() < deadline);
  throw new Error('Display did not settle for ' + map.instanceId);
}

async function paintRaster(map) {
  const previous = map.raster.getStats().committedFrames;
  const deadline = performance.now() + 5000;
  do {
    await paint(map);
    const current = map.raster.getStats();
    if (current.committedFrames > previous && !current.pendingFrames && !current.activeReads)
      return;
  } while (performance.now() < deadline);
  throw new Error('Raster did not present the requested style');
}

async function openProject(assets, authorize) {
  return createWorkspace({
    preset: editorPreset,
    crs: CRS,
    assets,
    authorize,
    plugins: [connectionPlugin, rasterPlugin, archivePlugin, snapshotPlugin, persistencePlugin],
  });
}

async function withDisplays(workspace, action, staging) {
  const root = document.createElement('div');
  root.style.cssText = 'position:fixed;left:-1100px;top:0;display:flex;pointer-events:none;';
  root.setAttribute('inert', '');
  document.body.append(root);
  const instances = [];
  async function open(create, instanceId, plugins) {
    const container = document.createElement('div');
    container.style.cssText = 'position:relative;width:400px;height:260px;';
    root.append(container);
    const map = await create({
      workspace,
      container,
      instanceId,
      renderer: 'canvas2d',
      autoResize: false,
      plugins,
      pixelRatio: 1,
    });
    instances.push(map);
    return map;
  }
  try {
    const left = await open(createEditor, 'shared-editor', [mapSnapshotPlugin]);
    if (staging) await staging.restoreEditor(left);
    const right = await open(createViewer, 'shared-viewer', [
      mapSnapshotPlugin,
      selectionPlugin,
      rasterDisplayPlugin,
      ...(staging?.viewerPlugins ?? []),
    ]);
    return await action(left, right);
  } finally {
    try {
      const closed = await Promise.allSettled(instances.map((map) => map.dispose()));
      for (const result of closed) if (result.status === 'rejected') throw result.reason;
      check(
        root.querySelectorAll('canvas').length === 0,
        'a disposed pane retained canvas resources',
      );
    } finally {
      root.remove();
    }
  }
}

async function verifyMeasurement(editor, viewer) {
  check(!viewer.services.has('measure'), 'viewer installed measurement eagerly');
  const handle = viewer.use(measurePlugin);
  try {
    await handle.ready;
    viewer.tools.activate('measure-distance');
    viewer.measure.add([101, 31]);
    viewer.measure.add([101.01, 31]);
    const result = viewer.measure.finish();
    check(
      result.unit === 'metres' && result.distance > 950 && result.distance < 960,
      'viewer measurement CRS or units',
    );
    check(!editor.services.has('measure'), 'measurement escaped its host');
    check(!(await viewer.measure.canSave(EDGES)), 'read-only measurement can be saved');
    await blocked(() => viewer.measure.save(EDGES), 'ACCESS_DENIED');
    viewer.tools.cancel();
    same(viewer.measure.get().coordinates, [], 'measurement draft survived cancel');
    return Math.round(result.distance);
  } finally {
    await handle.dispose();
    check(
      !viewer.services.has('measure') && !viewer.tools.list().includes('measure-distance'),
      'measurement service or tool survived unload',
    );
  }
}

async function verifyLinks(left, right) {
  const reports = [];
  const installed = left.use(
    linkMapsPlugin({
      target: right,
      camera: true,
      styles: [['districts', 'outlines']],
      bidirectional: true,
      onError: (error) => reports.push(error),
    }),
  );
  try {
    await installed.ready;
    left.jumpTo({ center: [101.125, 31], scale: 75 });
    same(right.getCenter(), left.getCenter(), 'camera link');
    left.setPaintProperty('districts', 'fill-color', '#22a685');
    check(right.getLayer('outlines').paint['fill-color'] === '#22a685', 'forward style link');
    right.setPaintProperty('outlines', 'fill-color', '#355c9d');
    check(left.getLayer('districts').paint['fill-color'] === '#355c9d', 'reverse style link');
    check(right.getLayer('outlines').source === AREAS, 'linked style replaced its target source');
  } finally {
    await installed.dispose();
  }
  const prior = right.getCamera();
  left.jumpTo({ center: [101, 31], scale: 80 });
  left.setPaintProperty('districts', 'fill-color', '#f5a236');
  same(right.getCamera(), prior, 'uninstalled link moved the viewer');
  check(
    right.getLayer('outlines').paint['fill-color'] === '#355c9d',
    'uninstalled link carried a paint change',
  );
  check(!reports.length, 'linking reported an error');
}

async function moveBoundary(workspace, left, right, owners) {
  const [west, east, boundary] = owners;
  left.addLayer({
    id: 'districts',
    source: AREAS,
    type: 'fill',
    paint: { 'fill-color': '#9ec9ab' },
  });
  right.addLayer({
    id: 'outlines',
    source: AREAS,
    type: 'fill',
    paint: { 'fill-color': '#e1eaf4' },
  });
  right.addLayer({ id: 'boundary', source: EDGES, type: 'line', paint: { 'line-width': 2 } });
  left.jumpTo({ center: MIDPOINT, scale: 80 });
  right.jumpTo({ center: [101, 30.75], scale: 64 });
  left.selection.set([west]);
  right.selection.set([east]);
  const selections = () => {
    same(left.selection.getAll(), [west], 'editor selection');
    same(right.selection.getAll(), [east], 'viewer selection');
  };
  selections();
  check(
    !right.workspace.services.has('mutation') && !right.services.has('editing'),
    'viewer received write services',
  );
  check(!(await right.can('edit', { source: AREAS })), 'viewer can edit');
  check(!workspace.services.has('operations'), 'editor requires analysis');
  const both = () => Promise.all([paint(left), paint(right)]);
  await workspace.history.clear();
  const commits = [];
  left.on('commit', (event) => commits.push(event));
  const viewerCommits = [];
  right.on('commit', (event) => viewerCommits.push(event));
  await both();
  const drag = left.editing.nearestVertex(left.project(...MIDPOINT));
  check(drag && hit(right, MIDPOINT, boundary), 'initial boundary picks in both maps');
  const vertex = drag.vertex;
  const nativeOwners = workspace.topology.inspect(vertex).owners;
  check(
    nativeOwners.length === 3 &&
      owners.every((owner) =>
        nativeOwners.some(
          (entry) =>
            entry.sourceId === owner.sourceId &&
            entry.dataLayerId === owner.dataLayerId &&
            entry.featureId === owner.featureId,
        ),
      ),
    'missing boundary owner',
  );
  const first = left.features.snapshot(west);
  await left.editing.beginVertex(drag);
  left.editing.preview(MOVED);
  same(right.topology.inspect(vertex).coordinate, MIDPOINT, 'preview leaked to viewer');
  left.editing.cancel();
  same(left.features.snapshot(west), first, 'cancel mutated topology');
  check(!left.canUndo() && !commits.length, 'cancel published a change');
  const editingCamera = left.getCamera(),
    viewCamera = right.getCamera();
  await left.editing.beginVertex(drag);
  left.editing.preview(MOVED);
  await left.editing.finish();
  await both();
  check(
    commits.length === 1 &&
      viewerCommits.length === 1 &&
      commits[0].commitId === viewerCommits[0].commitId,
    'expected one shared commit',
  );
  check(
    commits[0].commitId && commits[0].impact.features.length === 3,
    'edit omitted shared owners',
  );
  same(right.topology.inspect(vertex).coordinate, MOVED, 'viewer missed the moved boundary');
  check(
    hit(right, MOVED, boundary) && !hit(right, MIDPOINT, boundary),
    'viewer hit stale linework',
  );
  check(
    hit(left, [101.1, 31], west) && !hit(left, [101.1, 31], east),
    'editor retained old filled faces',
  );
  selections();
  same(left.getCamera(), editingCamera, 'edit moved the editor camera');
  same(right.getCamera(), viewCamera, 'edit moved the viewer camera');
  check(left.canUndo() && !right.canUndo(), 'read-only history leaked');
  const top = await left.history.peek('undo');
  check(
    top?.commitId === commits[0].commitId &&
      top.sourceIds.includes(AREAS) &&
      top.sourceIds.includes(EDGES),
    'missing authorized shared history summary',
  );
  check(
    !(await right.workspace.services.get('history')?.peek('undo')),
    'read-only history summary leaked',
  );
  check(await left.undoAsync(), 'boundary undo failed');
  await both();
  check(
    hit(right, MIDPOINT, boundary) && !hit(right, MOVED, boundary),
    'viewer failed to reverse the edit',
  );
  check(hit(left, [101.1, 31], east), 'editor failed to reverse the edit');
  check(!left.canUndo() && left.canRedo(), 'expected a single history step');
  check(await left.redoAsync(), 'boundary redo failed');
  await both();
  check(hit(right, MOVED, boundary), 'missing replayed boundary');
  check(
    workspace.persistence.status(AREAS).pending && workspace.persistence.status(EDGES).pending,
    'missing updated write-back flags',
  );
  await blocked(
    () => right.attributes.update(west, { name: 'write bypass' }),
    'SERVICE_UNAVAILABLE',
  );
  check(left.getProperties(west).name === 'West', 'rejected viewer write reached the editor');
  await verifyLinks(left, right);
  const measuredMetres = await verifyMeasurement(left, right);
  selections();
  const native = workspace.features.snapshot(west);
  await right.setDisplayCRS('EPSG:3857');
  same(workspace.features.snapshot(west), native, 'display projection touched the native revision');
  check(
    left.getDisplayCRS().coordinateSystem === 'EPSG:4490' &&
      right.getDisplayCRS().coordinateSystem === 'EPSG:3857',
    'display CRS isolation',
  );
  return {
    owners: nativeOwners.length,
    measuredMetres,
    commitsBeforeUndo: 1,
    undo: true,
    redo: true,
    selectionIsolated: true,
    linkDisposed: true,
  };
}

async function regroupArchive(workspace, historic, relative) {
  const { computePlugin } = await import('@mapseekai/emap/compute');
  const { analysisPlugin } = await import('@mapseekai/emap/analysis');
  const compute = workspace.use(computePlugin);
  try {
    await compute.ready;
    const analysis = workspace.use(analysisPlugin);
    try {
      await analysis.ready;
      const archive = () => workspace.features.snapshot(historic).datasetId;
      const boundary = () => workspace.features.snapshot(relative).datasetId;
      const revision = workspace.sources.getVersion(relative.sourceId);
      const work = await workspace.operations.run('sources.regroup', {
        sources: [relative.sourceId],
        target: 'new',
      });
      check(work.changed && archive() !== boundary(), 'regroup retained the old topology');
      check(workspace.sources.isCurrent(revision), 'regroup changed the source contents');
      check(await workspace.history.undoAsync(), 'regroup undo failed');
      check(archive() === boundary(), 'regroup undo lost the target');
    } finally {
      await analysis.dispose();
    }
  } finally {
    await compute.dispose();
  }
  check(!workspace.services.has('operations'), 'regroup left an operation registry installed');
}

async function verifyFailedLayout(assets, workspace, left, right, first, second) {
  const live = { workspace, windows: { districts: left, boundaries: right } };
  let selected = live;
  const candidate = await openProject(assets);
  const archive = await workspace.snapshot.capture();
  const progress = [];
  const windows = { districts: first, boundaries: second };
  const before = workspace.sources.getVersion(AREAS);
  const canvases = document.querySelectorAll('canvas').length;
  const startup = new Error('The viewer rejected its window configuration');
  try {
    await candidate.snapshot.restore(archive);
    await withDisplays(
      candidate,
      async (editor, viewer) => {
        await viewer.snapshot.restore(windows.boundaries);
        selected = { workspace: candidate, windows: { districts: editor, boundaries: viewer } };
      },
      {
        async restoreEditor(editor) {
          await editor.snapshot.restore(windows.districts);
          check(
            editor.hasSource(EDGES) && editor.getLayer('districts'),
            'candidate editor not ready',
          );
          progress.push('editor ready');
          editor.once('dispose', () => progress.push('editor disposed'));
        },
        viewerPlugins: [
          () => {
            progress.push('viewer started');
            return () => progress.push('viewer disposed');
          },
          () => {
            throw startup;
          },
        ],
      },
    );
    throw new Error('Both candidates mounted despite the injected failure');
  } catch (error) {
    check(
      error === startup || error.cause === startup || error.cause?.cause === startup,
      'unexpected candidate failure: ' + error.message,
    );
  } finally {
    await candidate.dispose();
  }
  same(
    progress,
    ['editor ready', 'viewer started', 'viewer disposed', 'editor disposed'],
    'candidate cleanup order',
  );
  check(
    selected === live && workspace.sources.isCurrent(before),
    'failed candidate replaced the open project',
  );
  same(await left.snapshot.capture(), first, 'candidate altered the old editor');
  same(await right.snapshot.capture(), second, 'candidate altered the old viewer');
  await Promise.all([paint(left), paint(right)]);
  check(document.querySelectorAll('canvas').length === canvases, 'candidate leaked a display');
}

async function verifyWorkspace() {
  const assets = new MemoryAssetStore();
  const workspace = await openProject(assets);
  let scenario;
  try {
    const service = createCRSService();
    const release = service.register({ ...CRS, aliases: ['Host Grid'] });
    try {
      check(
        service.parse('host   grid').coordinateSystem === 'EPSG:4490',
        'scoped CRS alias did not resolve',
      );
      await blocked(
        () => service.register({ ...CRSDefinitions.WGS84, aliases: ['pending', 'Host Grid'] }),
        'CRS_ALIAS_CONFLICT',
      );
      check(!service.resolve('pending'), 'conflict left behind an alias');
    } finally {
      release();
    }
    check(!service.resolve('Host Grid'), 'alias survived host cleanup');
    const driver = localFiles();
    driver.register(workspace);
    const resourceId = 'pipeline.geojson';
    const plan = await workspace.sources.preflightSource({
      entries: [
        areas(),
        {
          id: EDGES,
          type: 'vector',
          sourceCrs: CRS,
          format: 'geojson',
          resources: [{ connectionId: 'files', resourceId, mode: 'cached' }],
        },
      ],
    });
    check(
      plan.status === 'ready' && plan.plan.buildCount === 1,
      'expected one shared topology build',
    );
    await workspace.sources.confirmSource(plan.plan);
    const owners = [
      reference(workspace, AREAS, 'A'),
      reference(workspace, AREAS, 'B'),
      reference(workspace, EDGES, 'C'),
    ];
    const [west, , boundary] = owners;
    const fields = workspace.sources.getFields(boundary).map((field) => field.name);
    check(
      fields.includes('diameter') && workspace.getProperties(boundary).diameter === 80,
      'pipeline schema',
    );
    check(workspace.getSource(EDGES).getCRS().coordinateSystem === 'EPSG:4490', 'project grid');
    const blockedEntry = {
      ...line(
        'foreign',
        [
          [0, 0],
          [1, 1],
        ],
        'denied',
      ),
      sourceCrs: CRSDefinitions.WebMercator,
      preserveCrs: true,
      target: { source: AREAS },
    };
    const rejection = await workspace.sources.preflightSource({ entry: blockedEntry });
    check(
      rejection.status === 'rejected' &&
        rejection.code === 'CRS_CONFLICT' &&
        !workspace.hasSource('foreign'),
      'a prohibited reprojection was admitted',
    );
    await workspace.addSource('history', areas(), { target: 'new', sourceCrs: CRS });
    const historic = reference(workspace, 'history', 'A');
    await workspace.addSource('archive-boundary', line('archive-boundary', BOUNDARY, 'old'), {
      target: { source: 'history' },
      sourceCrs: CRS,
    });
    const relative = reference(workspace, 'archive-boundary', 'old');
    const historical = workspace.features.snapshot(historic).datasetId;
    check(
      historical !== workspace.features.snapshot(west).datasetId,
      'same-CRS archival input joined active geometry',
    );
    check(
      workspace.features.snapshot(relative).datasetId === historical,
      'explicit source target ignored',
    );
    await regroupArchive(workspace, historic, relative);
    const [boundaryEdit, mapA, mapB] = await withDisplays(workspace, async (left, right) => {
      const result = await moveBoundary(workspace, left, right, owners);
      await workspace.history.clear();
      const removal = await left.sources.preflightRemoveSource(AREAS);
      check(
        removal.visibleReferences.length === 1 &&
          removal.visibleReferences[0].layerId === 'districts',
        'visible reference disclosure',
      );
      await blocked(
        () => left.sources.confirmRemoveSource(removal, { detachLayers: true }),
        'ACCESS_DENIED',
      );
      check(
        left.getLayer('districts')?.source === AREAS &&
          right.getLayer('outlines')?.source === AREAS,
        'client detached its sibling',
      );
      const first = await left.snapshot.capture();
      const second = await right.snapshot.capture();
      await verifyFailedLayout(assets, workspace, left, right, first, second);
      await right.dispose();
      check(
        left.getSource(EDGES).status === 'ready' && left.selection.has(west),
        'removing the viewer damaged its sibling',
      );
      return [result, first, second];
    });
    const version = workspace.sources.getVersion(AREAS);
    const current = workspace.features.snapshot(west).datasetId;
    const stale = await workspace.sources.preflightSource({
      entry: line('outdated', BOUNDARY, 'S'),
    });
    check(stale.status === 'ready', 'expected a valid plan before restoration');
    const archive = await workspace.snapshot.capture();
    check(archive.datasets.length === 2, 'lost an independent dataset');
    const reopen = await openProject(assets);
    try {
      const datasets = archive.datasets.toReversed();
      same(
        datasets.map(({ id }) => id),
        [historical, current],
        'expected D2 before D1',
      );
      await reopen.snapshot.restore({ ...archive, datasets });
      await blocked(() => reopen.sources.confirmSource(stale.plan), 'STALE_REFERENCE');
      check(!reopen.hasSource('outdated'), 'old plan published into the new project');
      check(!reopen.sources.isCurrent(version), 'a stale source token survived restore');
      await withDisplays(reopen, async (left, right) => {
        await right.snapshot.restore(mapB);
        await left.snapshot.restore(mapA);
        same(left.getCamera(), mapA.camera, 'editor camera restore');
        same(right.getCamera(), mapB.camera, 'viewer camera restore');
        check(left.getLayer('districts').paint['fill-color'] === '#f5a236', 'editor style restore');
        check(right.getLayer('outlines').paint['fill-color'] === '#355c9d', 'viewer style restore');
        check(
          !left.selection.getAll().length && !right.selection.getAll().length,
          'selection entered the project archive',
        );
        const beforeA = left.features.describe(west).snapshot;
        const beforeB = left.features.describe(historic).snapshot;
        await reopen.addSource(
          'roads',
          line(
            'roads',
            [
              [100, 30],
              [102, 32],
            ],
            'R',
          ),
          { target: 'auto', sourceCrs: CRS },
        );
        const road = reference(reopen, 'roads', 'R');
        check(
          reopen.features.snapshot(road).datasetId === beforeA.datasetId,
          'automatic import targeted historic data',
        );
        check(
          left.features.describe(west).snapshot.topologyRevision > beforeA.topologyRevision,
          'current topology did not rebuild',
        );
        same(reopen.features.describe(historic).snapshot, beforeB, 'historical data changed');
        same(
          geometry(reopen, boundary).coordinates,
          [[101, 30], MOVED, [101, 32]],
          'default boundary drifted',
        );
        same(geometry(reopen, relative).coordinates, BOUNDARY, 'wrong sibling moved');
        same(await left.snapshot.capture(), mapA, 'editor state changed during import');
        same(await right.snapshot.capture(), mapB, 'viewer state changed during import');
        const pending = reopen.persistence.status(EDGES);
        check(
          pending.pending &&
            pending.origin.resources[0].resourceId === resourceId &&
            pending.target.externalRevision === 'v1' &&
            driver.saved.size === 0,
          'write-back state changed before rebind',
        );
        driver.register(reopen);
        await reopen.persistence.save(EDGES);
        const stored = JSON.parse(new TextDecoder().decode(driver.saved.get(resourceId)));
        same(
          stored.features[0].geometry.coordinates,
          geometry(reopen, boundary).coordinates,
          'wrong coordinates saved',
        );
        check(
          stored.features[0].id === 'C' &&
            !reopen.persistence.status(EDGES).pending &&
            reopen.persistence.status(AREAS).pending,
          'saving C changed another owner',
        );
      });
    } finally {
      await reopen.dispose();
    }
    scenario = {
      boundaryEdit,
      fields,
      nativeCRS: workspace.crs.coordinateSystem,
      aliasConflict: 'CRS_ALIAS_CONFLICT',
      preserveCrs: rejection.code,
      open: {
        independent: true,
        explicitTarget: true,
        reverseOrder: true,
        viewCount: 2,
        roadJoinedCurrent: true,
        staleVersionRejected: true,
        stalePlanRejected: true,
        boundarySaved: true,
      },
    };
  } finally {
    await workspace.dispose();
  }
  return scenario;
}

/** The visible host keeps the station panel and both of its existing map bindings. */
export function boundaryDemo(authorize) {
  let role = 'edit';
  return {
    authorize(request) {
      if (request.instanceId === 'loom-editor' && request.sourceIds?.includes(EDGES)) {
        if (role === 'hidden' || (role === 'read' && request.action === 'edit')) return false;
      }
      return authorize ? authorize(request) : true;
    },
    async show({ editor, viewer, workspace }) {
      await workspace.addSources([areas(), line(EDGES, BOUNDARY, 'C')]);
      for (const map of [editor, viewer]) {
        await map.setDisplayCRS(CRS);
        map.addLayer({
          id: 'districts',
          type: 'fill',
          source: AREAS,
          paint: { 'fill-color': '#9ec9ab', 'line-color': '#235449', 'line-width': 2 },
        });
        if (map === viewer) {
          map.addLayer({
            id: 'boundary',
            type: 'line',
            source: EDGES,
            paint: { 'line-color': '#a04412', 'line-width': 3 },
          });
        }
        map.jumpTo({ center: MIDPOINT, scale: 90 });
      }
      const panel = document.createElement('fieldset');
      panel.innerHTML = `<legend>主图共享边界</legend>
        <select aria-label="共享边界权限">
          <option value="edit">可编辑</option>
          <option value="read">只读</option>
          <option value="hidden">不可读</option>
        </select>
        <button type="button" id="move-boundary" disabled>移动共享边界</button>
        <output id="boundary-status" role="status"></output>`;
      const picker = panel.querySelector('select');
      const button = panel.querySelector('button');
      const status = panel.querySelector('output');
      const boundary = reference(editor, EDGES, 'C');
      const refresh = async () => {
        button.disabled = true;
        await Promise.all([settleDisplay(editor), settleDisplay(viewer)]);
        if (!editor.hasSource(EDGES)) {
          status.textContent = '部分关联数据不可读';
          return;
        }
        if (!(await editor.can('edit', { source: EDGES }))) {
          status.textContent = '共享边界只读';
          return;
        }
        button.disabled = geometry(editor, boundary).coordinates[1][0] !== MIDPOINT[0];
        status.textContent = button.disabled ? '共享边界已移动' : '共享边界可编辑';
      };
      const run = async (action) => {
        picker.disabled = button.disabled = true;
        try {
          await action();
        } catch (error) {
          status.textContent = error.message;
        } finally {
          picker.disabled = false;
        }
      };
      picker.onchange = () =>
        run(async () => {
          role = picker.value;
          await workspace.invalidateAccess();
          await refresh();
        });
      button.onclick = () =>
        run(async () => {
          const pick = editor.editing.nearestVertex(editor.project(...MIDPOINT));
          check(pick, '当前视口中未找到共享边界的中点');
          await editor.editing.beginVertex(pick);
          editor.editing.preview(MOVED);
          await editor.editing.finish();
          await refresh();
        });
      const detach = editor.on('commit', ({ origin }) => {
        if (origin === 'undo' || origin === 'redo') void run(refresh);
      });
      editor.once('dispose', () => {
        detach();
        panel.remove();
      });
      document.querySelector('#tools').after(panel);
      await refresh();
    },
  };
}

async function verifyRestrictions(readOnly) {
  let deniedAction = readOnly ? undefined : 'edit';
  const workspace = await openProject(
    new MemoryAssetStore(),
    ({ action, instanceId, sourceIds }) => {
      if (instanceId !== 'shared-editor' || !sourceIds?.includes(EDGES)) return true;
      return action !== deniedAction;
    },
  );
  try {
    await workspace.addSources([areas(), { ...line(EDGES, BOUNDARY, 'C'), readOnly }]);
    const west = reference(workspace, AREAS, 'A');
    const edge = reference(workspace, EDGES, 'C');
    const vertex = workspace.topology.vertex(workspace.topology.parts(edge)[0][0], 1);
    await workspace.history.clear();
    return await withDisplays(workspace, async (left, right) => {
      left.addLayer({ id: 'editable', type: 'fill', source: AREAS });
      left.jumpTo({ center: MIDPOINT, scale: 80 });
      await paint(left);
      const hit = left.editing.nearestVertex(left.project(...MIDPOINT));
      check(hit, 'the protected owner test needs a visible polygon pick');
      const token = left.features.snapshot(west);
      const retained = left.getSource(EDGES);
      check(retained.readOnly === readOnly, 'local owner flag did not match the scenario');
      check(await left.can('edit', { source: AREAS }), 'primary owner unexpectedly denied');
      check(!(await left.can('edit', { source: EDGES })), 'restricted owner editable');
      const oldExport = left.sources;
      let publications = 0;
      left.on('commit', () => {
        publications++;
      });
      const rejectEdit = async () => {
        const failure = await blocked(() => left.editing.beginVertex(hit), 'ACCESS_DENIED');
        check(
          !failure.message.includes(EDGES) && !left.editing.previewing,
          'a protected owner leaked in a draft',
        );
        await blocked(
          () =>
            left.mutation.apply({
              base: [token],
              changes: [{ type: 'vertex.move', target: vertex, coordinate: MOVED }],
            }),
          'ACCESS_DENIED',
        );
        same(
          right.topology.inspect(vertex).coordinate,
          MIDPOINT,
          'unauthorized edit reached owner',
        );
        same(left.features.snapshot(west), token, 'a blocked edit bumped the version');
        check(!left.canUndo() && !publications, 'unauthorized edit reached history or listeners');
      };
      await rejectEdit();
      if (!readOnly) {
        deniedAction = 'read';
        await workspace.invalidateAccess();
        check(!left.hasSource(EDGES) && right.hasSource(EDGES), 'read revocation scope');
        await blocked(() => retained.getLayers(), 'ACCESS_DENIED');
        await blocked(() => oldExport.exportSource(EDGES), 'ACCESS_DENIED');
        await rejectEdit();
        deniedAction = undefined;
        await workspace.invalidateAccess();
        check(left.hasSource(EDGES), 'read grant was not refreshed');
        check(await left.can('edit', { source: EDGES }), 'edit grant was not refreshed');
        await left.editing.beginVertex(hit);
        check(left.editing.previewing, 'edit did not resume after grant');
        left.editing.cancel();
        check(
          !left.editing.previewing && !left.canUndo() && !publications,
          'restored preview reached history',
        );
      }
      return readOnly ? ['protected-owner'] : ['edit-denied', 'read-revoked', 'access-restored'];
    });
  } finally {
    await workspace.dispose();
  }
}

function localFiles() {
  let revision = 'v1';
  let closes = 0;
  let rollbacks = 0;
  let receipt;
  const saved = new Map();
  const register = (host) =>
    host.connections.register(
      { id: 'files', name: 'Districts', type: 'file', assetId: 'local' },
      async () => ({
        list: async () => [],
        read: async (id) => ({
          value: line(id, BOUNDARY, 'C').data,
          externalRevision: revision,
          complete: true,
        }),
        prepare: async ({ requestId, target, files }) => ({
          rollback: async () => {
            rollbacks++;
          },
          commit: async () => {
            if (target.externalRevision !== revision)
              throw new EmapError('VERSION_CONFLICT', 'Revision conflict');
            revision = 'v2';
            saved.set(target.resourceId, files[0].content.slice());
            receipt = { requestId, resourceId: target.resourceId, externalRevision: revision };
            return receipt;
          },
        }),
        inspect: async (id) => (receipt?.requestId === id ? receipt : undefined),
        close: async () => {
          closes++;
        },
      }),
    );
  return {
    register,
    saved,
    get closes() {
      return closes;
    },
    get rollbacks() {
      return rollbacks;
    },
    set revision(value) {
      revision = value;
    },
  };
}

async function verifyStorage() {
  const assets = new MemoryAssetStore();
  const driver = localFiles();
  const grid = elevationGrid();
  const first = await openProject(assets);
  let project;
  try {
    driver.register(first);
    grid.register(first);
    await first.addSources(
      ['linked', 'cached'].map((mode) => ({
        id: mode,
        type: 'vector',
        format: 'geojson',
        target: 'new',
        crs: CRS,
        resources: [{ connectionId: 'files', resourceId: mode, mode }],
      })),
    );
    await first.addSource('grid', {
      type: 'raster',
      resources: [{ connectionId: 'imagery', resourceId: 'dem', mode: 'linked' }],
    });
    project = await first.snapshot.capture();
  } finally {
    await first.dispose();
  }
  check(driver.closes === 1, 'the original project left the data provider open');
  const reopened = await openProject(assets);
  try {
    grid.register(reopened);
    await reopened.snapshot.restore(project);
    check(reopened.getSource('linked').status === 'unavailable', 'disconnected link status');
    check(reopened.getSource('cached').status === 'ready', 'offline copy status');
    const cache = reference(reopened, 'cached', 'C');
    const cachedGeometry = geometry(reopened, cache);
    driver.register(reopened);
    await reopened.persistence.refresh('linked');
    check(reopened.getSource('linked').status === 'ready', 'source rebind');
    const live = reference(reopened, 'linked', 'C');
    same(geometry(reopened, live), cachedGeometry, 'link geometry after rebind');
    await reopened.history.clear();
    const imagery = await withDisplays(reopened, async (left, right) => {
      const layer = (map) => map.getLayer('dem');
      const describe = left.rasters.describe('grid');
      check(describe.readOnly && describe.bands[0].noData === 0, 'DEM metadata');
      const version = left.sources.getVersion('grid');
      for (const map of [left, right]) {
        map.jumpTo({ center: [101, 30.5], scale: 125 });
        map.addLayer({
          source: 'grid',
          type: 'raster',
          id: 'dem',
          paint: { 'raster-contrast': 0 },
        });
      }
      await Promise.all([paint(left), paintRaster(right)]);
      right.setPaintProperty('dem', 'raster-contrast', 0.4);
      right.setPaintProperty('dem', 'raster-brightness-max', 0.8);
      await paintRaster(right);
      check(
        layer(right).paint['raster-contrast'] === 0.4 &&
          layer(right).paint['raster-brightness-max'] === 0.8,
        'viewer colour adjustment',
      );
      check(layer(left).paint['raster-contrast'] === 0, 'a raster style escaped the viewer');
      const read = async () =>
        Array.from(
          (await right.rasters.readWindow('grid', { level: 0, window: [0, 0, 2, 1], samples: [0] }))
            .data[0],
        );
      same(await read(), [0, 7], 'colour adjustment modified samples');
      const sample = await right.readPixel('dem', right.project(101.5, 30.5));
      check(
        sample?.sourceId === 'grid' &&
          sample.col === 1 &&
          sample.row === 0 &&
          sample.samples[0] === 7,
        'rendered imagery sample',
      );
      const transform = await blocked(
        () => right.setDisplayCRS('+proj=utm +zone=31 +datum=WGS84 +units=m +no_defs'),
        'UNSUPPORTED_CRS',
      );
      check(
        right.getDisplayCRS().coordinateSystem === 'EPSG:4490',
        'blocked raster projection changed the viewer',
      );
      check(
        !(await left.can('edit', { source: 'grid' })) &&
          !(await right.can('writeback', { source: 'grid' })),
        'imagery permission',
      );
      const edit = await blocked(
        () =>
          left.mutation.apply({
            base: [],
            changes: [
              { type: 'layer.delete', target: { sourceId: 'grid', dataLayerId: describe.id } },
            ],
          }),
        'READ_ONLY_DATASET',
      );
      const save = await blocked(() => reopened.persistence.save('grid'), 'READ_ONLY_DATASET');
      check(
        reopened.sources.isCurrent(version) && !left.canUndo(),
        'a rejected raster write published data',
      );
      same([...grid.pixels], [0, 7], 'borrowed pixels changed');
      await left.attributes.update(live, { name: 'road after rebind' });
      driver.revision = 'remote';
      await blocked(() => reopened.persistence.save('linked'), 'VERSION_CONFLICT');
      check(
        driver.rollbacks === 1 &&
          !driver.saved.size &&
          reopened.persistence.status('linked').pending,
        'failed save damaged pending data',
      );
      driver.revision = 'v1';
      const written = await reopened.persistence.save('linked');
      const file = JSON.parse(new TextDecoder().decode(driver.saved.get('linked')));
      check(
        file.features[0].properties.name === 'road after rebind' &&
          written.externalRevision === 'v2',
        'driver did not receive the committed row',
      );
      check(
        !reopened.persistence.status('linked').pending && !driver.saved.has('cached'),
        'linked save wrote to the wrong resource',
      );
      return {
        picked: sample.samples[0],
        transform: transform.code,
        contrast: layer(right).paint['raster-contrast'],
        samples: await read(),
        edit: edit.code,
        save: save.code,
      };
    });
    return {
      imagery,
      rebind: {
        linked: 'ready',
        cached: 'ready',
        conflictRolledBack: driver.rollbacks,
        revision: 'v2',
      },
    };
  } finally {
    await reopened.dispose();
    check(driver.closes === 2, 'rebound data driver remained open');
  }
}

async function verifyHostEngines(editor, reference) {
  const { readVector } = await import('@mapseekai/emap/data');
  const { ComputeRegistry, mapshaperRangeBackend, rangeQuery, queryBounds } = await import(
    '@mapseekai/emap/compute'
  );
  const { items } = editor.features.page(reference, { geometry: true, limit: 10 });
  const input = await readVector(
    {
      type: 'FeatureCollection',
      features: items.map(({ feature, properties, geometry }) => ({
        type: 'Feature',
        id: feature.featureId,
        properties,
        geometry,
      })),
    },
    { id: reference.sourceId },
  );
  const request = {
    operation: 'range',
    version: 1,
    layerId: input.layers[0].id,
    input,
    params: { bounds: [120.14, 30.24, 120.15, 30.25] },
  };
  const registry = new ComputeRegistry();
  const removeDefault = registry.register(mapshaperRangeBackend);
  const removeHost = registry.register({
    id: 'loom-stations',
    capabilities: [{ ...rangeQuery, conversion: 'native', location: 'main' }],
    async execute(query, layer) {
      const [xmin, ymin, xmax, ymax] = queryBounds(query);
      const { xx, yy, featureOffsets } = layer.shapes;
      const ids = [];
      for (const [index, id] of layer.featureIds.entries()) {
        for (let i = featureOffsets[index]; i < featureOffsets[index + 1]; i++) {
          if (xx[i] >= xmin && xx[i] <= xmax && yy[i] >= ymin && yy[i] <= ymax) {
            ids.push(id);
            break;
          }
        }
      }
      return { kind: 'ids', ids };
    },
  });
  try {
    const baseline = await registry.run(request);
    same(baseline, { kind: 'ids', ids: ['station'] }, 'closed extent excludes the boundary');
    same(
      await registry.run({ ...request, backend: 'loom-stations' }),
      baseline,
      'the alternate station engine changed feature identity',
    );
    removeHost();
    same(await registry.run(request), baseline, 'the host engine displaced the default');
    return baseline.ids;
  } finally {
    removeHost();
    removeDefault();
  }
}

/** Runs in the hosting SDK bundle, leaving the application's data, selection, history and optional services alone. */
export async function verifySharedHost(session) {
  const { editor, viewer, reference } = session;
  check(
    viewer && viewer.workspace.id === editor.workspace.id,
    'the current host needs two maps in the same workspace',
  );
  const before = session.current();
  const version = editor.sources.getVersion(reference.sourceId);
  const station = { ...reference, featureId: 'station' };
  const ownerCamera = editor.getCamera(),
    peerCamera = viewer.getCamera();
  const read = (map) => map.sources.getFields(reference).map((field) => field.name);
  same(read(viewer), read(editor), 'the two clients read a different field list');
  same(
    editor.getSource(reference.sourceId).getCRS(),
    viewer.getSource(reference.sourceId).getCRS(),
    'native station CRS disagreement',
  );
  const writable = editor.workspace.services.has('mutation');
  check(
    writable && !viewer.workspace.services.has('mutation') && (await session.verifyReadOnly()),
    'the caller-bound service facade',
  );
  const held = editor.workspace.services.require('mutation');
  await blocked(() => viewer.workspace.services.require('mutation'), 'SERVICE_UNAVAILABLE');
  const matchingStations = await verifyHostEngines(editor, reference);
  const boundary = await verifyWorkspace();
  const permissions = [...(await verifyRestrictions(true)), ...(await verifyRestrictions(false))];
  const persistence = await verifyStorage();
  check(
    editor.sources.isCurrent(version) && held === editor.workspace.services.require('mutation'),
    'host workspace service displaced',
  );
  same(editor.getCamera(), ownerCamera, 'host editor camera changed');
  same(viewer.getCamera(), peerCamera, 'host viewer camera changed');
  same(viewer.getProperties(station), editor.getProperties(station), 'host feature changed');
  same(session.current().analysis, before.analysis, 'host operation list changed');
  return {
    host: {
      fields: read(editor),
      matchingStations,
      crs: editor.getDisplayCRS().coordinateSystem,
      analysisInstalled: editor.workspace.services.has('operations'),
      viewerReadOnly: viewer.readOnly,
    },
    ...boundary,
    permissions,
    ...persistence,
    released: true,
  };
}
