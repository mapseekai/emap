import { createViewer } from '/dist/emap-viewer.mjs';

function fixture(width, height) {
  const container = document.body.appendChild(document.createElement('div'));
  container.style.cssText = 'position:relative;width:' + width + 'px;height:' + height + 'px';
  return container;
}

async function frame(map) {
  const before = map.rendering.stats();
  const seen = new Promise((resolve, reject) => {
    const error = map.once('error', (event) => {
      done();
      reject(event.error);
    });
    const done = map.once('render', () => {
      error();
      resolve();
    });
  });
  map.rendering.requestRender();
  await seen;
  const after = map.rendering.stats();
  if (after.frames !== before.frames + 1) throw new Error('Unexpected frame count');
  return after.vertices - before.vertices;
}

function pixel(map, coordinate) {
  const box = map.getContainer();
  const canvas = box.querySelector('canvas[data-renderer]');
  const [x, y] = map.project(...coordinate);
  const color = canvas
    .getContext('2d')
    .getImageData(
      Math.floor((x * canvas.width) / box.clientWidth),
      Math.floor((y * canvas.height) / box.clientHeight),
      1,
      1,
    );
  return Array.from(color.data);
}

const rings = [
  [
    [10, 10],
    [70, 10],
    [70, 70],
    [10, 70],
    [10, 10],
  ],
  [
    [40, 40],
    [100, 40],
    [100, 100],
    [40, 100],
    [40, 40],
  ],
  [
    [25, 25],
    [35, 25],
    [35, 35],
    [25, 35],
    [25, 25],
  ],
].map((ring) => ring.map((p) => p.map((n) => n - 64)));

export async function auditFills() {
  const checks = [];
  const container = fixture(128, 128);
  const map = await createViewer({ container, renderer: 'canvas2d', autoResize: false });
  try {
    async function alpha(name, shapes, sample, expected, options = {}) {
      const id = 'fill-' + checks.length;
      const features = shapes.map((shape, index) => ({
        type: 'Feature',
        id: index,
        properties: { color: '#224488' },
        geometry: {
          type: 'Polygon',
          coordinates: shape.map((ref) => (ref < 0 ? [...rings[~ref]].reverse() : rings[ref])),
        },
      }));
      await map.addSource(
        id,
        { type: 'vector', data: { type: 'FeatureCollection', features } },
        { target: 'new' },
      );
      const layer = map.getSource(id).getLayers()[0];
      map.addLayer({
        id,
        source: id,
        type: 'fill',
        'source-layer': layer.id,
        paint: {
          'fill-color': options.styled ? ['get', 'color'] : '#224488',
          'fill-opacity': options.opacity ?? 1,
          'line-width': 0,
        },
      });
      map.setExtent(options.cropped ? [-19, -19, -9, -9] : [-64, -64, 64, 64]);
      await frame(map);
      const actual = pixel(map, [sample - 64, sample - 64])[3];
      checks.push({ name, actual, expected, passed: Math.abs(actual - expected) <= 1 });
      map.removeLayer(id);
      await map.removeSource(id);
    }
    await alpha('overlap opaque', [[0], [1]], 50, 255);
    await alpha('coincident opaque', [[0], [0]], 50, 255);
    await alpha('overlap alpha', [[0], [1]], 50, 192, { opacity: 0.5 });
    await alpha('single alpha', [[0], [1]], 20, 128, { opacity: 0.5 });
    await alpha('hole', [[0, 2], [1]], 30, 0);
    await alpha('reversed hole', [[0, ~2], [1]], 30, 0);
    await alpha('overlap beyond a hole', [[0, 2], [1]], 50, 255);
    for (const n of [100, 101])
      await alpha(
        n + ' coincident features',
        Array.from({ length: n }, () => [0]),
        50,
        255,
      );
    await alpha('style bucket overlap', [[0], [1]], 50, 255, { styled: true });
    await alpha('viewport culling overlap', [[0, 2], [1]], 50, 255, { cropped: true });
    return checks;
  } finally {
    await map.dispose();
    container.remove();
  }
}

export async function auditPoints({ width, height, count }) {
  const checks = [];
  const check = (name, actual, passed) => checks.push({ name, actual, passed });
  const container = fixture(width, height);
  const map = await createViewer({ container, renderer: 'canvas2d', autoResize: false });
  let seed = 12345;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const point = (coordinates, id, properties = {}) => ({
    type: 'Feature',
    id,
    properties,
    geometry: { type: Array.isArray(coordinates[0]) ? 'MultiPoint' : 'Point', coordinates },
  });
  const color = '#123456';
  const paint = { 'circle-color': color, 'circle-radius': 4 };
  const region = [-80, -45, 80, 45];
  async function dots(id, features) {
    await map.addSource(
      id,
      { type: 'vector', data: { type: 'FeatureCollection', features } },
      { target: 'new' },
    );
    const layer = map.getSource(id).getLayers()[0];
    map.addLayer({ id, source: id, 'source-layer': layer.id, type: 'circle', pointLod: {}, paint });
    map.setExtent(region);
    return { sourceId: id, dataLayerId: layer.id };
  }
  async function drop(id) {
    map.removeLayer(id);
    await map.removeSource(id);
  }
  try {
    const ref = await dots(
      'dense',
      Array.from({ length: count }, (_, i) =>
        point([random() * 159 - 79.5, random() * 89 - 44.5], i),
      ),
    );
    const first = await frame(map);
    const home = map.getCamera();
    map.jumpTo({ ...home, scale: home.scale * 1.0005 });
    const adjacent = await frame(map);
    check('dense map', first, first > 0 && first < count * 0.9);
    check('nearby scale', adjacent, adjacent > 0 && adjacent < count * 0.9);
    const original = map.features.describe(ref).count;
    check('original count', original, original === count);
    const initialLod = map.rendering.stats().pointLod;
    const repeated = await frame(map);
    const warm = map.rendering.stats().pointLod;
    check(
      'warm draw reuses the visible components',
      warm,
      repeated === adjacent &&
        warm.builds === initialLod.builds &&
        warm.cacheHits === initialLod.cacheHits + 1 &&
        warm.submitted === repeated,
    );
    for (const x of [0.2, 0.4, 0.6, 0.8]) {
      map.jumpTo({ ...home, center: [x, 0] });
      const submitted = await frame(map);
      check('pan ' + x, submitted, submitted > 0 && submitted < count * 0.9);
    }
    if (count === 100000) {
      map.jumpTo(home);
      map.applyStyle('dense', { ...map.getLayer('dense'), pointLod: false });
      const submitted = await frame(map);
      check('full precision', submitted, submitted === count);
    }
    await drop('dense');
    await dots('parts', [
      point(
        Array.from({ length: 10000 }, (_, i) => [10.01 + i * 1e-9, 3.1]),
        'station',
      ),
    ]);
    const parts = await frame(map);
    check('thin individual MultiPoint coordinates', parts, parts > 0 && parts < 10);
    const part = map.queryRenderedFeatures(map.project(10.01, 3.1))[0];
    check('first component is stable', part?.vertex?.pointIndex, part?.vertex?.pointIndex === 0);
    const hit = part?.feature?.featureId;
    check('original MultiPoint ID', hit, hit === 'station');
    const rgba = pixel(map, [10.01, 3.1]);
    check('native point color', rgba, rgba.join() === '18,52,86,255');
    await drop('parts');
    await dots(
      'styled',
      Array.from({ length: 20000 }, (_, i) => point([0, 0], i, { visible: i % 2 })),
    );
    map.setPaintProperty('styled', 'circle-color', [
      'match',
      ['get', 'visible'],
      0,
      '#ff0000',
      '#0000ff',
    ]);
    for (const row of [0, 1]) {
      if (row === 1) map.setFilter('styled', ['>', ['get', 'visible'], 0]);
      const submitted = await frame(map);
      const actual = pixel(map, [0, 0]);
      check(
        'representative ' + row,
        { submitted, actual },
        submitted === 1 && actual[row * 2] === 255 && actual[2 - row * 2] === 0,
      );
      const id = map.queryRenderedFeatures(map.project(0, 0))[0]?.feature?.featureId;
      check('picked representative ' + row, id, id === row);
    }
    return { checks, first, adjacent, dpr: devicePixelRatio };
  } finally {
    await map.dispose();
    container.remove();
  }
}
