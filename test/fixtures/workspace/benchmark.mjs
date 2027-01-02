const args = new URLSearchParams(location.search);
const side = args.get('side') ?? 'after';
const mode = args.get('mode') ?? 'viewer';
const renderer = args.get('renderer') ?? 'canvas2d';
const count = Number(args.get('count') ?? 100000);
const points = mode === 'headless' || args.get('points') === 'true';
const old = side === 'before';
const host = document.querySelector('#map');
const result = document.querySelector('#result');
const errors = [];
window.addEventListener('error', (event) => errors.push(String(event.message)));
window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)));
const clock = () => performance.now();
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const memory = () => performance.memory?.usedJSHeapSize ?? null;

function fixture() {
  const features = [];
  for (let i = 0; i < count; i++) {
    const x = i % 400;
    const y = Math.floor(i / 400);
    const coordinates = [
      [
        [x, y],
        [x, y + 1],
        [x + 1, y + 1],
        [x + 1, y],
        [x, y],
      ],
    ];
    if (i % 64 === 13)
      coordinates.push([
        [x + 0.2, y + 0.2],
        [x + 0.8, y + 0.2],
        [x + 0.8, y + 0.8],
        [x + 0.2, y + 0.8],
        [x + 0.2, y + 0.2],
      ]);
    const scale = ([cx, cy]) => [(cx - 200) / 8, (cy - 125) / 8];
    const geometry = points
      ? { type: 'Point', coordinates: scale([x + 0.5, y + 0.5]) }
      : { type: 'Polygon', coordinates: coordinates.map((part) => part.map(scale)) };
    features.push({ type: 'Feature', id: i, properties: { seq: i, zone: i % 17 }, geometry });
  }
  return new TextEncoder().encode(JSON.stringify({ type: 'FeatureCollection', features }));
}

function check(value, message) {
  if (!value) throw new Error(message);
}

function inspectPixels() {
  const canvas = [...host.querySelectorAll('canvas')].find(
    (canvas) => canvas.width > 0 && canvas.height > 0,
  );
  check(canvas, 'no map surface');
  const probe = document.createElement('canvas');
  probe.width = 96;
  probe.height = 64;
  const ctx = probe.getContext('2d');
  ctx.drawImage(canvas, 0, 0, 96, 64);
  const data = ctx.getImageData(0, 0, 96, 64).data;
  let colored = 0;
  for (let i = 0; i < data.length; i += 4)
    if (data[i + 3] > 0 && data[i + 2] > data[i] + 30) colored++;
  return colored;
}

// The browser can discard a presented WebGPU texture before the next frame callback.
// Scope the hook to this fixture and sample both builds immediately after submission.
function observeGpu(sample, start) {
  if (renderer !== 'webgpu' || typeof GPUQueue === 'undefined') return () => {};
  const original = GPUQueue.prototype.submit;
  GPUQueue.prototype.submit = function submit(commands) {
    const value = original.call(this, commands);
    if (!sample.colored && host.querySelector('canvas')) {
      sample.colored = inspectPixels();
      if (sample.colored) sample.usableMs = clock() - start;
    }
    return value;
  };
  return () => {
    GPUQueue.prototype.submit = original;
  };
}

async function run() {
  check(
    ['before', 'after'].includes(side) && ['viewer', 'headless', 'editor'].includes(mode),
    'bad scenario',
  );
  check(count >= 400 && count <= 200000, 'out of bounds');
  const bytes = fixture();
  const sample = {
    side,
    mode,
    renderer,
    count,
    points,
    bytes: bytes.length,
    dpr: devicePixelRatio,
    viewport: [host.clientWidth, host.clientHeight],
    browser: navigator.userAgent,
    errors,
  };
  if (args.has('profile'))
    await new Promise((resolve) => {
      window.beginBenchmark = resolve;
    });
  const start = clock();
  const root = args.has('counters') ? '/observed/' : '/';
  const sdk = await import(root + side + '/' + (old ? 'emap' : 'emap-' + mode) + '.mjs');
  sample.moduleMs = clock() - start;
  const options = mode === 'headless' ? {} : { container: host, renderer };
  const map = old
    ? await sdk.Emap.create({ ...options, preset: mode })
    : await sdk[
        { viewer: 'createViewer', editor: 'createEditor', headless: 'createWorkspace' }[mode]
      ](options);
  sample.readyMs = clock() - start;
  sample.beforeDataRequests = performance
    .getEntriesByType('resource')
    .map((entry) => entry.name.split('/').pop());
  sample.beforeBytes = memory();
  const atLoad = clock();
  try {
    if (old) {
      const source = await sdk.TopologySource.fromBytes('parcels', bytes, {
        filename: 'parcels.geojson',
      });
      await map.addSource('parcels', source);
    } else {
      await map.addSource('parcels', { type: 'vector', format: 'geojson', data: bytes });
    }
    sample.importMs = clock() - atLoad;
    const layer = map.getSource('parcels').getLayers()[0];
    sample.featureCount = old ? layer.shapes?.length : layer.featureCount;
    check(sample.featureCount === count, `expected ${count} rows, found ${sample.featureCount}`);
    if (mode === 'headless') {
      const read = (i) =>
        old
          ? map.features.get({ source: 'parcels', layer: layer.id, id: i }).properties
          : map.sources.getProperties({ sourceId: 'parcels', dataLayerId: layer.id, featureId: i });
      check(read(count - 1).seq === count - 1, 'last row missing');
      sample.usableMs = clock() - start;
      const query = clock();
      let checksum = 0;
      for (let i = 0; i < 5000; i++) {
        const row = (i * 1597) % count;
        const properties = read(row);
        check(properties.seq === row && properties.zone === row % 17, 'wrong feature');
        checksum += properties.seq;
      }
      sample.queryMs = clock() - query;
      sample.queries = 5000;
      sample.checksum = checksum;
    } else {
      const stop = observeGpu(sample, start);
      map.addLayer({
        id: 'parcels',
        source: 'parcels',
        type: points ? 'circle' : 'fill',
        paint: points
          ? { 'circle-color': '#2563eb', 'circle-radius': 4 }
          : { 'fill-color': '#2563eb', 'fill-opacity': 1 },
      });
      const extent = count === 100000 ? [-1.5, -1, 1.5, 1] : [-25, -15.625, 25, 15.625];
      map.setExtent(old ? new sdk.Bounds(...extent) : extent);
      if (args.has('inspect')) {
        window.currentMap = map;
        window.sdk = sdk;
      }
      sample.frames = 0;
      try {
        while (!sample.colored) {
          await frame();
          sample.frames++;
          sample.colored ||= inspectPixels();
          check(clock() - start < 30000, 'no painted pixels within 30s');
        }
        sample.usableMs ??= clock() - start;
      } finally {
        stop();
      }
      if (count === 100000 && !points)
        check(sample.colored >= 6000, 'incomplete grid or transparent first frame');
      const atQuery = clock();
      let checksum = 0;
      const total = count === 100000 ? 512 : 1;
      for (let i = 0; i < total; i++) {
        const row = count === 100000 ? 400 * (119 + (i % 11)) + 191 + ((i * 7) % 18) : 0;
        const x = ((row % 400) + 0.5 - 200) / 8,
          y = (Math.floor(row / 400) + 0.5 - 125) / 8;
        if (!points && row % 64 === 13) continue;
        const hits = map.queryFeatures(map.project(x, y));
        check(
          hits.some((hit) => {
            const properties = old ? hit.properties : map.getProperties(hit.feature);
            return properties.seq === row && properties.zone === row % 17;
          }),
          'missed feature ' + row,
        );
        checksum += row;
        sample.queries = (sample.queries ?? 0) + 1;
      }
      sample.checksum = checksum;
      sample.queryMs = clock() - atQuery;
      sample.backend = map.getRenderer();
      check(sample.backend === renderer, 'backend mismatch ' + sample.backend);
    }
    sample.totalMs = clock() - start;
    sample.liveBytes = memory();
    sample.requests = performance
      .getEntriesByType('resource')
      .map((entry) => ({ name: entry.name.split('/').pop(), size: entry.encodedBodySize }));
    if (args.has('inspect')) {
      window.currentMap = map;
      window.sdk = sdk;
      if (mode === 'editor') {
        if (old) map.vertexEdit.enable();
        else map.tools.activate('vertex');
        if (!points && count === 100000) {
          const { watchEditor } = await import('/inspect.mjs');
          window.inspection = watchEditor({
            map,
            host,
            old,
            renderer,
            inspectPixels,
            observeGpu,
            errors,
          });
        }
      }
    }
  } finally {
    if (!window.currentMap) {
      await map.dispose();
      check(!host.querySelector('canvas'), 'surface leaked');
      sample.closedBytes = memory();
    }
  }
  check(!errors.length, errors.join(', '));
  return sample;
}

run()
  .then((sample) => {
    window.sample = sample;
    result.textContent = JSON.stringify(sample, null, 2);
  })
  .catch((error) => {
    window.sample = { side, mode, errors: [...errors, String(error), error.stack] };
    result.textContent = JSON.stringify(window.sample, null, 2);
  });
