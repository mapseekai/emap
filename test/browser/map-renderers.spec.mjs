import { test, expect } from '@playwright/test';
import { allRenderers, devices, startDisplay, closeDisplay } from './fixtures/native-scene.mjs';

for (const renderer of allRenderers) {
  test(`${renderer} paints ordered source layers, polygon holes, markers, filters and feature identity`, async ({
    page,
  }) => {
    await startDisplay(page, renderer);
    const result = await page.evaluate(async () => {
      const { add, feature, sample, map, frame } = nativeScene;
      await add(
        'area',
        'fill',
        [
          feature('Polygon', [
            [
              [-3, -2],
              [3, -2],
              [3, 0],
              [-3, 0],
              [-3, -2],
            ],
            [
              [-0.5, -1.5],
              [-0.5, -0.5],
              [0.5, -0.5],
              [0.5, -1.5],
              [-0.5, -1.5],
            ],
          ]),
        ],
        { 'fill-color': '#2266cc', 'fill-opacity': 0.75, 'line-width': 0 },
      );
      await add(
        'road',
        'line',
        [
          feature('LineString', [
            [-3, 1],
            [0, 2],
            [3, 1],
          ]),
        ],
        { 'line-color': '#22aa44', 'line-width': 8 },
      );
      await add('point', 'circle', [feature('Point', [0, 1], { name: 'Station' })], {
        'circle-color': '#ee2222',
        'circle-radius': 10,
      });
      const pixels = await sample([
        [0, 1],
        [0, -1],
        [-2, -1],
        [0, 2],
      ]);
      const hit = map.queryFeatures(map.project(0, 1))[0];
      const properties = map.getProperties(hit.feature);
      map.setFilter('point', ['==', ['get', 'name'], 'Hidden']);
      const hidden = await sample([[0, 1]]);
      const noPick = map.queryFeatures(map.project(0, 1));
      map.setFilter('point');
      map.setPaintProperty('point', 'circle-radius', 0);
      const empty = await sample([[0, 1]]);
      map
        .setPaintProperty('point', 'circle-radius', 10)
        .setPaintProperty('point', 'circle-fill', false)
        .setPaintProperty('point', 'circle-stroke-width', 3);
      const hollow = await sample([
        [0, 1],
        [0.1, 1],
        [0.2, 1],
      ]);
      await frame();
      return { pixels, properties, noPick, hidden, empty, hollow };
    });
    const [point, hole, area, line] = result.pixels;
    expect(point[0]).toBeGreaterThan(180);
    expect(hole[3]).toBe(0);
    expect(area[2]).toBeGreaterThan(170);
    expect(area[3]).toBeGreaterThan(150);
    expect(line[1]).toBeGreaterThan(140);
    expect(result.properties.name).toBe('Station');
    expect(result.noPick).toEqual([]);
    expect(result.hidden[0][3]).toBe(0);
    expect(result.empty[0][3]).toBe(0);
    expect(result.hollow[0][3]).toBe(0);
    expect(result.hollow[1][0]).toBeGreaterThan(180);
    expect(result.hollow[2][3]).toBe(0);
    await closeDisplay(page);
  });

  test(`${renderer} submits current camera pixels during real input and immediately honors style changes`, async ({
    page,
  }) => {
    await startDisplay(page, renderer);
    const before = await page.evaluate(async () => {
      const { add, map, frame } = nativeScene;
      await add(
        'poi',
        'circle',
        { type: 'Point', coordinates: [0, 0] },
        { 'circle-color': 'red', 'circle-radius': 14 },
      );
      await frame();
      return map.getCamera();
    });
    await page.mouse.move(400, 300);
    await page.mouse.down();
    try {
      await page.mouse.move(460, 320, { steps: 4 });
      const state = await page.evaluate(async () => {
        const { map, sample } = nativeScene;
        const moved = map.getCamera();
        const [fresh, old] = await sample([[0, 0], map.unproject(400, 300)]);
        map.setPaintProperty('poi', 'circle-color', 'blue');
        const [blue] = await sample([[0, 0]]);
        map.setLayerVisibility('poi', false);
        const [hidden] = await sample([[0, 0]]);
        return { moved, fresh, old, hidden, blue };
      });
      expect(state.moved.center).not.toEqual(before.center);
      expect(state.fresh[0]).toBeGreaterThan(200);
      expect(state.old[3]).toBe(0);
      expect(state.blue[2]).toBeGreaterThan(200);
      expect(state.hidden[3]).toBe(0);
    } finally {
      await page.mouse.up();
    }
    await page.mouse.wheel(0, -160);
    await expect
      .poll(() => page.evaluate(() => nativeScene.map.getCamera().scale))
      .toBeGreaterThan(before.scale);
    await page.evaluate(async () => {
      const { map, frame } = nativeScene;
      await map.flyTo({ center: [1, 1], scale: 220 }, 120);
      await frame();
    });
    await expect.poll(() => page.evaluate(() => nativeScene.map.getCenter())).toEqual([1, 1]);
    await closeDisplay(page);
  });

  test(`${renderer} preserves exact native raster samples, alpha and layer order`, async ({
    page,
  }) => {
    await startDisplay(page, renderer);
    const result = await page.evaluate(async () => {
      const { map, add, frame, sample } = nativeScene;
      await add(
        'under',
        'circle',
        { type: 'Point', coordinates: [0, 0] },
        { 'circle-radius': 18, 'circle-color': '#2266cc' },
      );
      const file = await (await fetch('../fixtures/example-geotiff.tif')).blob();
      const meta = await map.raster.addFile('image', new File([file], 'example.tif'), {
        workerUrl: new URL('../emap-geotiff-worker.js', location.href).href,
      });
      await map.setDisplayCRS(meta.crs);
      map.fitBounds(meta.bounds);
      await frame();
      while (map.raster.getStats().pendingFrames) await new Promise(requestAnimationFrame);
      const [red] = await sample([[116.005, 39.995]]);
      const raw = await map.readPixel('image', map.project(116.005, 39.995));
      const previous = map.raster.getStats().readRequests;
      map.raster.setStyle('image', { opacity: 0.5 });
      const [half] = await sample([[116.005, 39.995]]);
      const reads = map.raster.getStats().readRequests;
      await map.raster.remove('image');
      await frame();
      return { red, half, raw, previous, reads, remaining: map.raster.getLayers().length };
    });
    expect(result.raw.samples).toEqual([180, 0, 0]);
    expect(result.red[0]).toBeGreaterThan(140);
    expect(result.half[3]).toBeCloseTo(128, -1);
    expect(result.reads).toBe(result.previous);
    expect(result.remaining).toBe(0);
    await closeDisplay(page);
  });
}

for (const renderer of devices)
  test(`${renderer} recovery resets the surface, restores fills and symbols and retains exact picks`, async ({
    page,
  }) => {
    await startDisplay(page, renderer);
    const result = await page.evaluate(async () => {
      const { add, feature, map, container, frame, pixels } = nativeScene;
      await add('marker', 'circle', [feature('Point', [0, 0], { name: 'A' })], {
        'circle-radius': 9,
        'circle-color': '#882255',
      });
      map.setLabel('marker', { field: 'name', fontSize: 16, color: '#00ff00', offset: [0, 23] });
      await document.fonts.ready;
      const before = container.querySelector('canvas');
      const settledPixels = async () => {
        const deadline = performance.now() + 10000;
        do {
          if ((await frame()).pending) continue;
          const data = await pixels();
          if (!map.rendering.stats().pending) return data;
        } while (performance.now() < deadline);
        throw new Error('Display did not settle after loading glyphs');
      };
      const initial = await settledPixels();
      const hit = map.queryFeatures(map.project(0, 0))[0].feature;
      const recovery = map.rendering.recoverDevice();
      await Promise.all([recovery, map.rendering.recoverDevice()]);
      const current = await settledPixels();
      return {
        recovered: map.rendering.stats().recoveries,
        marker: current.some((n, i) => i % 4 === 0 && n > 100 && current[i + 3] > 0),
        label: current.some((n, i) => i % 4 === 1 && n > 180 && current[i + 2] > 0),
        detached: !before.isConnected,
        retired: [before.width, before.height],
        identity:
          JSON.stringify(map.queryFeatures(map.project(0, 0))[0].feature) === JSON.stringify(hit),
        equal: initial.length === current.length && current.every((n, i) => n === initial[i]),
      };
    });
    expect(result).toEqual({
      recovered: 1,
      marker: true,
      label: true,
      detached: true,
      retired: [0, 0],
      identity: true,
      equal: true,
    });
    await closeDisplay(page);
  });

test('a requested unavailable WebGL2 provider rejects and cleans the host', async ({ page }) => {
  await page.goto('/mapseekai/emap/examples/luma-benchmark/?parameters=open');
  await page.waitForFunction(() => !!window.emap?.createViewer);
  const result = await page.evaluate(async () => {
    const host = document.body.appendChild(document.createElement('div'));
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      return type === 'webgl2' ? null : original.call(this, type, ...args);
    };
    try {
      const map = await emap.createViewer({ container: host, renderer: 'webgl2' });
      await map.dispose();
      return { rejected: false };
    } catch (error) {
      return {
        rejected: true,
        message: error.message,
        count: host.querySelectorAll('canvas').length,
      };
    } finally {
      HTMLCanvasElement.prototype.getContext = original;
      host.remove();
    }
  });
  expect(result.rejected).toBe(true);
  expect(result.count).toBe(0);
});

for (const renderer of allRenderers) {
  test(`${renderer} matches marker outlines and displayed point components when picking and dragging`, async ({
    page,
  }) => {
    await startDisplay(page, renderer, { editor: true });
    const result = await page.evaluate(async () => {
      const { map, sample, add, frame } = nativeScene;
      await add(
        'marker',
        'circle',
        { type: 'Point', coordinates: [0, 0] },
        {
          'circle-radius': 20,
          'circle-color': '#007744',
        },
      );
      const marks = [];
      for (const [shape, dx, dy] of [
        ['square', 18, 18],
        ['circle', 18, 18],
        ['triangle', 0, 15],
        ['triangle-down', 0, -15],
        ['cross', 10, 10],
      ]) {
        map.setPaintProperty('marker', 'circle-shape', shape);
        const [x, y] = map.project(0, 0);
        const probe = [x + dx, y + dy];
        const [pixel] = await sample([map.unproject(...probe)]);
        const hits = map.queryRenderedFeatures(probe, 0);
        marks.push([shape, pixel[3] > 0, hits.length]);
      }
      map.setPaintProperty('marker', 'circle-opacity', 0);
      await frame();
      map.editing.setSnapping({ pixels: 3 });
      const transparent = Boolean(map.editing.snap(map.project(0, 0)));
      await add(
        'stations',
        'circle',
        {
          type: 'MultiPoint',
          coordinates: [
            [1.25, 0],
            [1.27, 0],
          ],
        },
        { 'circle-radius': 6 },
        { pointLod: { cellSize: 50 } },
      );
      await frame();
      const pixel = map.project(1.27, 0);
      const hit = map.editing.nearestVertex(pixel);
      const picked = map.queryRenderedFeatures(pixel, 0)[0].vertex.pointIndex;
      const snapped = map.editing.snap(pixel).coordinate;
      await map.editing.beginVertex(hit);
      map.editing.preview([2, 0]);
      await map.editing.finish();
      const coordinates = map.features.get(hit.feature, { geometry: true }).geometry.coordinates;
      return { marks, transparent, picked, snapped, coordinates };
    });
    expect(result).toEqual({
      marks: [
        ['square', true, 1],
        ['circle', false, 0],
        ['triangle', false, 0],
        ['triangle-down', false, 0],
        ['cross', false, 0],
      ],
      transparent: false,
      picked: 0,
      snapped: [1.25, 0],
      coordinates: [
        [2, 0],
        [1.27, 0],
      ],
    });
    await closeDisplay(page);
  });
}
