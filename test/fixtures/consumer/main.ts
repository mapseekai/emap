import { createViewer, viewerPreset } from '@mapseekai/emap/presets/viewer';
import { indexPlugin, rasterPlugin } from '@mapseekai/emap/presets/headless';
import { composePresets } from '@mapseekai/emap/runtime';
import type { MapInstance } from '@mapseekai/emap/presets/viewer';
import '@mapseekai/emap/style.css';

const target = document.querySelector<HTMLElement>('#map')!;
const output = document.querySelector('output')!;
const scenario = new URLSearchParams(location.search).get('case') ?? 'vector';
const started = performance.now();
const checkpoints: Record<string, number> = {};
const requests = () =>
  performance.getEntriesByType('resource').map((entry) => new URL(entry.name).pathname);
const errors: string[] = [];

function assert(value: unknown, reason: string): asserts value {
  if (!value) throw new Error(reason);
}
function mark(step: string) {
  checkpoints[step] = performance.now() - started;
}

function sample() {
  const ctx = target.querySelector('canvas')?.getContext('2d');
  assert(ctx, 'Missing display canvas');
  const { width, height } = ctx.canvas;
  return Array.from(ctx.getImageData(width / 2, height / 2, 1, 1).data);
}

async function until(ready: () => boolean) {
  const deadline = performance.now() + 15000;
  while (!ready()) {
    if (errors.length) throw new Error(errors.join(', '));
    if (performance.now() > deadline) throw new Error('Display never reached its expected state');
    await new Promise(requestAnimationFrame);
  }
}

async function tile(map: MapInstance) {
  await map.addSource('ocean', {
    type: 'raster-tile',
    tiles: ['/ocean.png?z={z}&x={x}&y={y}'],
    options: { minzoom: 0, maxzoom: 0 },
  });
  map.addLayer({ id: 'base', source: 'ocean', type: 'raster' });
  await until(() => sample().join(',') === '32,115,190,255');
  return { color: sample() };
}

async function raster(map: MapInstance, remote: boolean) {
  const { rasterDisplayPlugin } = await import('@mapseekai/emap/display');
  const plugin = map.use(rasterDisplayPlugin);
  await plugin.ready;
  const path = '/example-geotiff.tif';
  if (remote) {
    await map.addSource('r', { type: 'raster', data: new URL(path, location.href).href });
    map.addLayer({ id: 'r', source: 'r', type: 'raster' });
  } else {
    const response = await fetch(path);
    assert(response.ok, 'Missing GeoTIFF fixture');
    const file = new File([await response.blob()], 'example.tif');
    await map.raster.addFile('r', file);
  }
  const info = map.rasters.describe('r');
  const level = info.levels[0].id;
  const request = { level, window: [0, 0, 4, 4] as const, samples: [0] };
  const abort = new AbortController();
  const cancelled = map.rasters.readWindow('r', request, abort.signal);
  abort.abort();
  await cancelled.then(
    () => {
      throw new Error('Window was published after cancellation');
    },
    (error: unknown) => {
      assert(
        error instanceof Error && error.name === 'AbortError',
        'Wrong cancellation result: ' + String(error),
      );
    },
  );
  const read = () => map.rasters.readWindow('r', request);
  const corner = Array.from((await read()).data[0]);
  assert(corner.length === 16 && corner.every(Number.isFinite), 'Malformed native samples');
  assert(Array.from((await read()).data[0]).join() === corner.join(), 'Cached samples differ');
  map.fitBounds(await map.raster.getBounds('r'));
  await until(() => {
    const stats = map.raster.getStats();
    return (
      stats.presentedTiles > 0 &&
      !stats.pendingFrames &&
      !stats.activeReads &&
      !stats.queuedReads &&
      sample()[3] === 255
    );
  });
  const color = sample();
  const stats = map.raster.getStats();
  assert(!(await map.can('edit', { source: 'r' })), 'Read-only raster accepted an edit');
  const windows = map.rasters.stats('r');
  assert(windows.hits > 0 && windows.leases === 0, 'Window cache or lease accounting failed');
  const processing = map.raster.getProcessingStats('r');
  const transfers = performance
    .getEntriesByType('resource')
    .filter(
      (timing): timing is PerformanceResourceTiming =>
        timing instanceof PerformanceResourceTiming && new URL(timing.name).pathname === path,
    )
    .map(({ responseStatus, encodedBodySize }) => ({
      status: responseStatus,
      bytes: encodedBodySize,
    }));
  if (remote) {
    const completed = transfers.filter((t) => t.status !== 0);
    assert(
      completed.length > 1 && completed.every((t) => t.status === 206),
      'Expected only partial responses',
    );
    assert(completed[0].bytes === 8, 'Missing byte-range probe');
    map.removeLayer('r');
    await map.removeSource('r');
  } else await map.raster.remove('r');
  assert(!map.getSource('r'), 'Reader stayed registered after removal');
  await plugin.dispose();
  assert(!map.services.has('raster'), 'Raster handle outlived its plugin');
  return {
    color,
    corner,
    transfers,
    windows,
    cacheBytes: stats.cachedBytes,
    largestDecodedJob: processing?.largestJobBytes,
    reservedBytes: processing?.reservedBytes,
    levels: info.levels.length,
    tiles: stats.presentedTiles,
    workers: stats.performance.workers,
  };
}

async function vector(map: MapInstance) {
  const line = {
    type: 'Feature',
    id: 'axis',
    properties: { name: 'road' },
    geometry: {
      type: 'LineString',
      coordinates: [
        [-1, 0],
        [1, 0],
      ],
    },
  };
  await map.addSource('streets', { type: 'vector', format: 'geojson', data: line });
  mark('firstPath');
  const layer = map.getSource('streets')!.getLayers()[0];
  const ref = { sourceId: 'streets', dataLayerId: layer.id, featureId: 'axis' };
  const before = map.features.snapshot(ref);
  await map.addSource('paths', {
    type: 'vector',
    data: {
      ...line,
      geometry: {
        type: 'LineString',
        coordinates: [
          [1, 0],
          [-1, 0],
        ],
      },
    },
  });
  mark('appended');
  assert(
    before.datasetId === map.features.snapshot(ref).datasetId,
    'Auto grouping did not reuse the dataset',
  );
  map.addLayer({
    id: 'lines',
    source: 'streets',
    type: 'line',
    paint: { 'line-color': '#2073be', 'line-width': 4 },
  });
  map.setExtent([-2, -1.5, 2, 1.5]);
  await until(() => sample()[3] > 0);
  const version = map.features.snapshot(ref);
  const indexes = map.workspace.services.require('indexes');
  const beforeTopology = indexes.stats(ref);
  assert(
    !beforeTopology.nodeBytes && !beforeTopology.usageBytes,
    'Static viewer allocated edit indexes',
  );
  const start = performance.now();
  const vertex = map.topology.vertex(map.topology.parts(ref)[0][0], 0);
  const owners = map.topology.inspect(vertex).owners.length;
  const topologyMs = performance.now() - start;
  const built = indexes.stats(ref);
  assert(built.usageBytes > 0 && built.nodeBytes > 0, 'Topology query did not index shared owners');
  assert(owners === 2, 'Reversed shared edge lost an owner');
  for (let i = 0; i < 100; i++) {
    const hits = map.queryFeatures(map.project(0, 0));
    assert(
      hits.some((hit) => hit.kind === 'vector' && hit.feature.featureId === 'axis'),
      'Missing line pick',
    );
    assert(map.getProperties(ref).name === 'road', 'Attribute mismatch');
  }
  assert(version.revision === map.features.snapshot(ref).revision, 'Reads mutated the data');
  const warm = indexes.stats(ref);
  assert(
    warm.usageBytes === built.usageBytes && warm.nodeBytes === built.nodeBytes,
    'Repeated reads grew topology indexes',
  );
  await indexes.clear(ref);
  const cleared = indexes.stats(ref);
  assert(!cleared.nodeBytes && !cleared.usageBytes, 'Cleared topology indexes retained bytes');
  return { color: sample(), owners, picks: 100, topologyMs, beforeTopology, built, warm, cleared };
}

async function run() {
  const edge = Math.PI * 6378137;
  const spatial =
    scenario === 'tile' ? { crs: 'EPSG:3857', extent: [-edge, -edge, edge, edge] as const } : {};
  const map = await createViewer({
    preset: composePresets(viewerPreset, {
      workspace:
        scenario === 'vector'
          ? [indexPlugin]
          : scenario === 'geotiff' || scenario === 'range'
            ? [rasterPlugin]
            : [],
    }),
    container: target,
    autoResize: false,
    renderer: 'canvas2d',
    ...spatial,
  });
  map.on('error', ({ error }) => errors.push(String(error)));
  map.on('rastererror', ({ error }) => errors.push(String(error)));
  try {
    mark('ready');
    const boot = requests();
    assert(
      !boot.some((path) => /mapshaper|geotiff-worker/i.test(path)),
      'Viewer loaded a decoder during startup',
    );
    assert(
      !map.services.has('editing') && !map.workspace.services.has('history'),
      'Unrequested editor services',
    );
    const result =
      scenario === 'tile'
        ? await tile(map)
        : scenario === 'geotiff' || scenario === 'range'
          ? await raster(map, scenario === 'range')
          : scenario === 'resident'
            ? await (await import('./resident')).residentSnapshot()
            : await vector(map);
    mark('visible');
    const resources = requests();
    const response = await fetch('/chunk-provenance.json');
    assert(response.ok, 'Consumer bundle provenance is missing');
    const { topology }: { topology: string } = await response.json();
    assert(topology && !boot.includes(topology), 'Viewer loaded Mapshaper at startup');
    const vendor = resources.filter((name) => name === topology);
    assert(
      vendor.length === (scenario === 'vector' ? 1 : 0),
      'Unexpected topology vendor requests',
    );
    assert(!errors.length, errors.join(', '));
    return { scenario, checkpoints, boot, result, resources, topology };
  } finally {
    await map.dispose();
    assert(!target.querySelector('canvas'), 'Map retained a canvas after disposal');
  }
}
run()
  .then((result) => {
    output.value = JSON.stringify(result, null, 2);
    output.dataset.status = 'passed';
  })
  .catch((error: unknown) => {
    output.value = JSON.stringify(
      { scenario, error: String(error), errors, requests: requests() },
      null,
      2,
    );
    output.dataset.status = 'failed';
  });
