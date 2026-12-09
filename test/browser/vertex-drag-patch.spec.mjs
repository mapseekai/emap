import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';

const probes = [
  [-0.85, 0.5],
  [-0.93, 0.8],
  [0.4, 1.07],
  [-1.3, 0.25],
  [2, 2],
  [-1, 0.25],
  [-0.65, 0.25],
];
const close = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 5);

async function runtime(page) {
  await page.route('**/vertex-drag-fixture/**', async (route) => {
    const name = new URL(route.request().url()).pathname.split('/').at(-1);
    if (name === 'index.html')
      return route.fulfill({
        contentType: 'text/html',
        body: '<style>*{margin:0}#map{position:relative;width:800px;height:600px;background:white}</style><div id="map"></div>',
      });
    if (name === 'emap-geometry-worker.js')
      return route.fulfill({ path: resolve('dist', name), contentType: 'text/javascript' });
    return route.abort();
  });
  await page.goto('/vertex-drag-fixture/index.html');
  await page.addScriptTag({ path: resolve('dist/mapshaper-vendor.js') });
  await page.addScriptTag({ path: resolve('dist/emap.js') });
}

async function install(page, renderer, parcels = 0, offscreen = false) {
  await runtime(page);
  await page.evaluate(
    async ({ backend, parcels, offscreen }) => {
      const map = (window.dragMap = await emap.Emap.create({
        container: document.querySelector('#map'),
        renderer: backend,
      }));
      const add = async (id, filename, data) => {
        if (id === 'draw')
          for (let i = 0; i < parcels; i++) {
            const x = (offscreen ? 15 : 1.5) + (i % 317) * 0.0075,
              y = (offscreen ? 6.1 : -1.9) + Math.floor(i / 317) * 0.012,
              w = 0.0045,
              arc = data.arcs.length;
            data.arcs.push([
              [x, y],
              [x, y + w],
              [x + w, y + w],
              [x + w, y],
              [x, y],
            ]);
            data.objects.faces.geometries.push({ type: 'Polygon', arcs: [[arc]] });
          }
        const source = new emap.TopologySource(id);
        await source.setData({ filename, content: new TextEncoder().encode(JSON.stringify(data)) });
        await map.addSource(id, source);
      };
      await add('under', 'under.geojson', {
        type: 'Polygon',
        coordinates: [
          [
            [-4, -4],
            [-4, 4],
            [4, 4],
            [4, -4],
            [-4, -4],
          ],
        ],
      });
      map.addLayer({
        id: 'under',
        type: 'fill',
        source: 'under',
        paint: { 'fill-color': '#22aa44', 'line-width': 0 },
      });
      await add('draw', 'faces.topojson', {
        type: 'Topology',
        arcs: [
          [
            [-1, -1],
            [-1, 1],
          ],
          [
            [-1, 1],
            [1, 1],
            [1, -1],
            [-1, -1],
          ],
          [
            [-1.5, -0.5],
            [-1.5, 0.65],
            [-0.2, 0.65],
            [-0.2, -0.5],
            [-1.5, -0.5],
          ],
        ],
        objects: {
          faces: {
            type: 'GeometryCollection',
            geometries: [
              { type: 'Polygon', arcs: [[0, 1]] },
              { type: 'Polygon', arcs: [[2]] },
            ],
          },
          boundary: { type: 'GeometryCollection', geometries: [{ type: 'LineString', arcs: [0] }] },
        },
      });
      map.addLayer({
        id: 'faces',
        source: 'draw',
        'source-layer': 'faces',
        type: 'fill',
        paint: {
          'fill-color': '#4422ee',
          'fill-opacity': 0.5,
          'line-color': '#4422ee',
          'line-width': 1,
        },
      });
      map.addLayer({
        id: 'edge',
        source: 'draw',
        'source-layer': 'boundary',
        type: 'line',
        paint: { 'line-color': '#ee2211', 'line-width': 5 },
      });
      map.setExtent(new emap.Bounds(-4, -3, 4, 3));
      const id = map
        .queryFeatures(map.getTransform().project(0, 0))
        .find((hit) => hit.source === 'draw' && hit.geometryType === 'polygon').layer;
      map.vertexEdit.setOptions({
        layers: [id],
        snapToVertex: false,
        snapToEdge: false,
        hoverVertexColor: '#00caff',
      });
      map.vertexEdit.enable();
      map.render();
    },
    { backend: renderer, parcels, offscreen },
  );
  await page.waitForFunction(() => dragMap.ctx.render._painter.frameComplete !== false);
}

async function xy(page, point) {
  return page.evaluate(([x, y]) => dragMap.getTransform().project(x, y), point);
}
async function pixels(page, samples = probes) {
  const points = await page.evaluate(
    (ps) => ps.map((p) => dragMap.getTransform().project(...p)),
    samples,
  );
  const data = (await page.locator('#map').screenshot()).toString('base64');
  return page.evaluate(
    async ({ data, points }) => {
      const image = await createImageBitmap(
        await (await fetch('data:image/png;base64,' + data)).blob(),
      );
      const canvas = new OffscreenCanvas(image.width, image.height),
        ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      const colors = points.map(([x, y]) =>
        [
          ...ctx.getImageData(
            Math.round((x * image.width) / 800),
            Math.round((y * image.height) / 600),
            1,
            1,
          ).data,
        ].slice(0, 3),
      );
      image.close();
      return colors;
    },
    { data, points },
  );
}
for (const renderer of ['webgl2', 'canvas2d', 'webgpu']) {
  test(
    renderer +
      ': the first drag frame replaces the old fill and shared edge without erasing other layers',
    async ({ page }) => {
      await install(page, renderer);
      const original = await xy(page, [-1, 1]),
        moved = await xy(page, [-0.3, 1.5]);
      await page.mouse.move(...original);
      await page.waitForFunction(() => dragMap.vertexEdit._hoverType === 'vertex');
      await page.evaluate(() => {
        dragMap.ctx.render._overlayCanvas.style.visibility = 'hidden';
      });
      const before = await pixels(page);
      await page.mouse.down();
      await page.mouse.move(...moved);
      await page.waitForFunction(
        () =>
          dragMap.ctx.render._canvas.style.clipPath ||
          (dragMap.ctx.render.backend === 'webgpu' &&
            dragMap.ctx.render._painter.frameComplete &&
            !dragMap.ctx.render._pendingRender),
      );
      const during = await pixels(page);
      for (const i of [0, 1, 2, 5, 6])
        expect(close(before[i], during[i]), 'changed sample ' + i).toBe(false);
      for (const i of [3, 4])
        expect(close(before[i], during[i]), 'unrelated sample ' + i).toBe(true);
      expect(during[6][0]).toBeGreaterThan(180);
      const marker = await page.evaluate((p) => {
        const c = dragMap.ctx.render._overlayCanvas,
          d = c.width / 800;
        return [
          ...c.getContext('2d').getImageData(Math.round(p[0] * d), Math.round(p[1] * d), 1, 1).data,
        ];
      }, moved);
      expect(marker[1]).toBeGreaterThan(150);
      expect(marker[3]).toBeGreaterThan(230);
      await page.mouse.up();
      await page.waitForFunction(
        () =>
          !dragMap.ctx.render._canvas.style.clipPath &&
          dragMap.ctx.render._painter.frameComplete !== false,
      );
      const committed = await pixels(page);
      for (let i = 0; i < probes.length; i++)
        expect(close(committed[i], during[i]), 'commit sample ' + i).toBe(true);
      await page.evaluate(() => dragMap.undo());
      await expect
        .poll(async () => (await pixels(page)).every((p, i) => close(p, before[i])))
        .toBe(true);
      await page.evaluate(() => dragMap.redo());
      await expect
        .poll(async () => (await pixels(page)).every((p, i) => close(p, committed[i])))
        .toBe(true);
      await page.mouse.move(...moved);
      await page.mouse.down();
      await page.mouse.move(...original);
      await page.waitForFunction(
        () =>
          dragMap.ctx.render._canvas.style.clipPath ||
          (dragMap.ctx.render.backend === 'webgpu' &&
            dragMap.ctx.render._painter.frameComplete &&
            !dragMap.ctx.render._pendingRender),
      );
      await page.evaluate(() => dragMap.vertexEdit.disable());
      await page.mouse.up();
      await expect
        .poll(async () => (await pixels(page)).every((p, i) => close(p, committed[i])))
        .toBe(true);
      expect(await page.evaluate(() => dragMap.ctx.render._canvas.style.clipPath)).toBe('');
      await page.evaluate(() => dragMap.dispose());
    },
  );
}

for (const action of ['release at B', 'cancel', 'close edit scope']) {
  test(
    'queued vertex preview: ' + action + ' before the next animation frame',
    async ({ page }) => {
      await install(page, 'webgl2');
      const result = await page.evaluate(async (action) => {
        const map = dragMap,
          h = map.vertexEdit,
          render = map.ctx.render;
        // This case needs a queued local preview, not the fallback for a still-loading scene.
        while (render._pendingRender || render._painter.frameComplete === false)
          await new Promise(requestAnimationFrame);
        const tx = action === 'close edit scope' ? map.beginTransaction() : null;
        const send = (kind, xy) => {
          const [x, y] = map.getTransform().project(...xy);
          return h.handlePointer({
            kind,
            point: { x, y },
            button: 0,
            modifiers: { shift: false, ctrl: false, alt: false, meta: false },
            originalEvent: new Event('pointer' + kind),
          });
        };
        window.readShared = (point) => {
          const s = map.getSource('draw'),
            a = s.getArcs();
          return ['faces', 'boundary'].map((name) => {
            const layer = s.getLayers().find((l) => l.name === name);
            const iter = a.getShapeIter(layer.shapes[0][0]);
            while (iter.hasNext())
              if (Math.hypot(iter.x - point[0], iter.y - point[1]) < 1e-7) return true;
            return false;
          });
        };
        let moves = 0;
        map.on('vertex_moved', () => moves++);
        send('move', [-1, 1]);
        const down = send('down', [-1, 1]);
        send('move', [-0.5, 1.2]);
        const queued = !!map.ctx.render._vertexRegion && !map.ctx.render._canvas.style.clipPath;
        const atA = readShared([-0.5, 1.2]);
        if (action === 'release at B') send('up', [-0.3, 1.5]);
        else if (tx) tx.rollback();
        else h.disable();
        return { down, queued, atA, moves };
      }, action);
      expect(result).toEqual({
        down: 'exclusive',
        queued: true,
        atA: [true, true],
        moves: action === 'release at B' ? 1 : 0,
      });
      await page.evaluate(
        () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
      );
      const b = action === 'release at B';
      expect(await page.evaluate(() => readShared([-0.5, 1.2]))).toEqual([false, false]);
      expect(await page.evaluate(() => readShared([-0.3, 1.5]))).toEqual([b, b]);
      expect(await page.evaluate(() => readShared([-1, 1]))).toEqual([!b, !b]);
      expect(await page.evaluate(() => dragMap.ctx.render._canvas.style.clipPath)).toBe('');
      expect(await page.evaluate(() => dragMap.canUndo())).toBe(b);
      if (b) {
        await page.evaluate(() => dragMap.undo());
        expect(await page.evaluate(() => dragMap.canUndo())).toBe(false);
        expect(await page.evaluate(() => readShared([-1, 1]))).toEqual([true, true]);
      }
      await page.evaluate(() => dragMap.dispose());
    },
  );
}

for (const renderer of ['webgl2', 'webgpu', 'canvas2d']) {
  test(`${renderer}: crossing translucent strokes keep their native blend during an unrelated drag`, async ({
    page,
  }) => {
    await install(page, renderer);
    await page.evaluate(async () => {
      const m = dragMap,
        s = new emap.TopologySource('cross');
      const coords = [
        [
          [-0.9, 0],
          [0.9, 0],
        ],
        [
          [0.2, -0.8],
          [0.2, 0.8],
        ],
        [
          [-0.6, -0.9],
          [-0.6, 0.9],
        ],
        [
          [-0.6, 0],
          [0.4, 0],
        ],
      ];
      await s.setData({
        filename: 'cross.geojson',
        content: new TextEncoder().encode(
          JSON.stringify({
            type: 'FeatureCollection',
            features: coords.map((coordinates) => ({
              type: 'Feature',
              properties: {},
              geometry: { type: 'LineString', coordinates },
            })),
          }),
        ),
      });
      await m.addSource('cross', s);
      m.addLayer({
        id: 'cross',
        source: 'cross',
        type: 'line',
        paint: { 'line-color': 'rgba(255,0,0,.4)', 'line-width': 10 },
      });
      m.ctx.render._overlayCanvas.style.visibility = 'hidden';
      m.render();
    });
    const cross = [
        [0.2, 0],
        [-0.6, 0],
        [0.3, 0],
        [0.2, 0.4],
      ],
      start = await xy(page, [-1, 1]),
      away = await xy(page, [-0.89, 1.1]);
    await page.mouse.move(...start);
    await page.waitForFunction(() => dragMap.vertexEdit._hoverType === 'vertex');
    const before = await pixels(page, cross);
    await page.mouse.down();
    await page.mouse.move(...away);
    for (const point of [away, start]) {
      await page.mouse.move(...point);
      await page.evaluate(
        () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
      );
      const during = await pixels(page, cross);
      expect(during.every((p, i) => close(p, before[i]))).toBe(true);
    }
    await page.mouse.up();
    await page.evaluate(() => dragMap.dispose());
  });
}

test('dense parcel interiors outside the swept edges are not enumerated for a vertex drag', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'The same candidate pruning applies to all main painters');
  await runtime(page);
  const start = await page.evaluate(async () => {
    const map = (window.dragMap = await emap.Emap.create({
      container: document.querySelector('#map'),
      renderer: 'webgl2',
      geometryWorkerUrl: '/vertex-drag-fixture/emap-geometry-worker.js',
    }));
    const square = (x, y, w, h) => ({
      type: 'Feature',
      properties: {},
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [x, y],
            [x, y + h],
            [x + w, y + h],
            [x + w, y],
            [x, y],
          ],
        ],
      },
    });
    const features = [square(-3, -2, 6, 4)],
      n = 317;
    for (let i = 0; i < 99999; i++)
      features.push(
        square(
          -2.55 + ((i % n) * 5.1) / n,
          -1.75 + (Math.floor(i / n) * 3.5) / n,
          2.8 / n,
          1.9 / n,
        ),
      );
    const source = new emap.TopologySource('dense');
    await source.setData({
      filename: 'dense.geojson',
      content: new TextEncoder().encode(JSON.stringify({ type: 'FeatureCollection', features })),
    });
    await map.addSource('dense', source);
    map.addLayer({
      id: 'faces',
      source: 'dense',
      type: 'fill',
      paint: {
        'fill-color': '#2563eb',
        'fill-opacity': 0.35,
        'line-width': 1,
        'line-color': '#2563eb',
      },
    });
    map.setExtent(new emap.Bounds(-4, -3, 4, 3));
    const p = map.getTransform().project(-3, 2),
      hit = map.queryFeatures(p).find((h) => h.source === 'dense');
    map.vertexEdit.setOptions({ layers: [hit.layer], snapToVertex: false, snapToEdge: false });
    map.vertexEdit.enable();
    map.render();
    return p;
  });
  await page.waitForFunction(
    () => dragMap.ctx.render._painter.frameComplete && !dragMap.ctx.render._pendingRender,
  );
  await page.mouse.move(...start);
  await page.waitForFunction(() => dragMap.vertexEdit._hoverType === 'vertex');
  await page.mouse.down();
  await page.evaluate(() => {
    const q = dragMap.ctx.cache._featureQuery,
      get = q.getRenderCandidates.bind(q);
    window.seenParcels = new Set();
    q.getRenderCandidates = (...args) => {
      const found = get(...args);
      if (args[3] && found) for (const id of found) seenParcels.add(id);
      return found;
    };
  });
  await page.mouse.move(start[0] - 25, start[1] - 10, { steps: 8 });
  await page.waitForFunction(
    () =>
      dragMap.ctx.render._canvas.style.clipPath ||
      (dragMap.ctx.render.backend === 'webgpu' &&
        dragMap.ctx.render._painter.frameComplete &&
        !dragMap.ctx.render._pendingRender),
  );
  const seen = await page.evaluate(() => seenParcels.size);
  expect(seen).toBeGreaterThan(0);
  expect(seen).toBeLessThan(10000);
  // The second move sweeps through the dense interior. Fall back without truncating candidates
  // or leaving the previous cutout in place while the native frame is being prepared.
  const final = [start[0] + 180, start[1] + 150];
  await page.mouse.move(...final);
  await page.waitForFunction(
    () => dragMap.vertexEdit._dragRegion?.native && !dragMap.ctx.render._canvas.style.clipPath,
  );
  expect(
    await page.evaluate((p) => {
      const a = dragMap.getSource('dense').getArcs().getVertex2(1);
      const q = dragMap.getTransform().project(...a);
      return Math.hypot(q[0] - p[0], q[1] - p[1]);
    }, final),
  ).toBeLessThan(1);
  await page.mouse.up();
  await page.waitForFunction(
    () => dragMap.ctx.render._painter.frameComplete && !dragMap.ctx.render._pendingRender,
  );
  await page.evaluate(() => dragMap.undo());
  expect(await page.evaluate(() => dragMap.getSource('dense').getArcs().getVertex2(1))).toEqual([
    -3, 2,
  ]);
  await page.evaluate(() => dragMap.dispose());
});

test('the last native preview arrives while the pointer is stationary, without a pointerup or a redraw request', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium');
  await install(page, 'webgl2', 99998);
  await page.waitForFunction(
    () =>
      dragMap.ctx.render._painter.frameComplete &&
      !dragMap.ctx.render._painter.stats.geometryChunks.pending,
  );
  const start = await xy(page, [-1, 1]);
  await page.mouse.move(...start);
  await page.waitForFunction(() => dragMap.vertexEdit._hoverType === 'vertex');
  await page.evaluate(() => {
    dragMap.ctx.render._overlayCanvas.style.visibility = 'hidden';
  });
  await page.mouse.down();
  await page.evaluate(async () => {
    const h = dragMap.vertexEdit;
    for (let i = 0; i < 8; i++) {
      const [x, y] = dragMap.getTransform().project(-0.55 + (0.25 * i) / 7, 1.16 + (0.34 * i) / 7);
      h.handlePointer({
        kind: 'move',
        point: { x, y },
        button: 0,
        modifiers: {},
        originalEvent: new Event('pointermove'),
      });
      await new Promise(requestAnimationFrame);
    }
  });
  await expect.poll(async () => (await pixels(page, [[-0.65, 0.25]]))[0][0]).toBeGreaterThan(180);
  expect(await page.evaluate(() => dragMap.vertexEdit._dragRegion.native)).toBe(true);
  await page.evaluate(() => {
    dragMap.vertexEdit.disable();
    dragMap.dispose();
  });
});

for (const change of ['paint while dragging', 'paint', 'visibility', 'data', 'camera', 'stalled']) {
  const name = change === 'stalled'
    ? 'a stalled vertex build releases its viewport snapshot'
    : `unrelated ${change} is visible while vertex geometry is blocked`;
  test(name, async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium');
    await install(page, 'webgl2', 99998, true);
    await page.waitForFunction(() => !dragMap.ctx.render._painter.stats.geometryChunks.pending);
    const start = await xy(page, [-1, 1]),
      end = await xy(page, [-0.3, 1.5]);
    await page.mouse.move(...start);
    await page.waitForFunction(() => dragMap.vertexEdit._hoverType === 'vertex');
    await page.evaluate(() => {
      const r = dragMap.ctx.render;
      r._overlayCanvas.style.visibility = 'hidden';
      const worker = r._painter.chunks.worker;
      const gate = new Promise((resolve) => (window.releaseGeometry = resolve));
      for (const key of ['build', 'buildBatch']) {
        const build = worker[key].bind(worker);
        worker[key] = async (...args) => {
          await gate;
          return build(...args);
        };
      }
    });
    await page.mouse.down();
    await page.mouse.move(...end);
    await page.waitForFunction(() => !!dragMap.ctx.render._canvas.style.clipPath);
    if (change !== 'paint while dragging') {
      await page.mouse.up();
      await page.waitForFunction(() => dragMap.ctx.render._painter.stats.geometryChunks.pending > 0);
      // The commit itself must preserve the moved shared boundary, not roll back to the old frame.
      expect(close((await pixels(page, [[-0.65, 0.25]]))[0], [238, 34, 17])).toBe(true);
    }
    if (change === 'stalled') {
      await page.waitForFunction(() => document.querySelectorAll('#map canvas').length === 2);
      const pending = await page.evaluate(() => dragMap.ctx.render._painter.stats.geometryChunks.pending);
      expect(pending).toBeGreaterThan(0);
    } else {
      const mask = await page.evaluate(async (kind) => {
        if (kind.startsWith('paint')) dragMap.setPaintProperty('under', 'fill-color', '#ffcc22');
        if (kind === 'visibility') dragMap.setLayerVisibility('under', 'none');
        if (kind === 'camera') dragMap.setExtent(new emap.Bounds(9, 7, 17, 13));
        if (kind === 'data') {
          const polygon = {
            type: 'Polygon',
            coordinates: [[[-3, -1], [-3, 1], [-2, 1], [-2, -1], [-3, -1]]],
          };
          await dragMap.getSource('under').setData({
            filename: 'under.geojson',
            content: new TextEncoder().encode(JSON.stringify(polygon)),
          });
        }
        return dragMap.ctx.render._canvas.style.clipPath;
      }, change);
      expect(mask).toBe('');
      const sample = change === 'camera' ? [13, 10] : [2, 2];
      const expected = change.startsWith('paint') ? [255, 204, 34] : [255, 255, 255];
      await expect.poll(async () => (await pixels(page, [sample]))[0]).toEqual(expected);
    }
    if (change === 'paint while dragging') await page.mouse.up();
    await page.evaluate(() => window.releaseGeometry());
    await page.waitForFunction(() => dragMap.ctx.render._painter.frameComplete);
    if (change === 'data') {
      const moved = await pixels(page, [[-2.5, 0], [2, 2]]);
      expect(moved).toEqual([[34, 170, 68], [255, 255, 255]]);
    }
    await page.evaluate(() => dragMap.dispose());
  });
}

for (const dpr of [1, 1.25, 1.5, 2]) {
  test.describe(`viewport bitmap at DPR ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });
    test('an opaque cover stays seamless at a fractional origin, through transformed layout and resize', async ({
      page,
    }) => {
      await install(page, 'webgl2');
      await page.evaluate(() => {
        const el = document.querySelector('#map');
        el.style.marginLeft = '11.5px';
        el.style.marginTop = '3.25px';
        dragMap.ctx.render._overlayCanvas.style.visibility = 'hidden';
        dragMap.addLayer({
          id: 'cover',
          source: 'under',
          type: 'fill',
          paint: { 'fill-color': '#223344', 'line-width': 0 },
        });
        dragMap.render();
        window.dragInput = (kind, x, y) => {
          const p = dragMap.getTransform().project(x, y);
          return dragMap.vertexEdit.handlePointer({
            kind,
            point: { x: p[0], y: p[1] },
            button: 0,
            modifiers: {},
            originalEvent: new Event('pointer' + kind),
          });
        };
      });
      const interior = async () => {
        const data = (await page.locator('#map').screenshot()).toString('base64');
        return page.evaluate(async (str) => {
          const im = await createImageBitmap(
            await (await fetch('data:image/png;base64,' + str)).blob(),
          );
          const c = new OffscreenCanvas(im.width, im.height),
            ctx = c.getContext('2d');
          ctx.drawImage(im, 0, 0);
          im.close();
          const margin = Math.ceil(45 * devicePixelRatio);
          const a = ctx.getImageData(
            margin,
            margin,
            c.width - 2 * margin,
            c.height - 2 * margin,
          ).data;
          let wrong = 0;
          for (let i = 0; i < a.length; i += 4)
            if (
              Math.abs(a[i] - 34) > 5 ||
              Math.abs(a[i + 1] - 51) > 5 ||
              Math.abs(a[i + 2] - 68) > 5
            )
              wrong++;
          return wrong;
        }, data);
      };
      await expect.poll(interior).toBe(0);
      await page.evaluate(() => {
        dragInput('move', -1, 1);
        dragInput('down', -1, 1);
        dragInput('move', -0.27, 1.53);
      });
      await page.waitForFunction(() => dragMap.ctx.render._canvas.style.clipPath);
      expect(await interior()).toBe(0);
      await page.evaluate(() => {
        const el = document.querySelector('#map');
        el.style.transformOrigin = '0 0';
        el.style.transform = 'translate(0.75px,1.5px) scale(0.95)';
        dragInput('move', -0.3, 1.45);
      });
      expect(await interior()).toBe(0);
      await page.evaluate(() => {
        document.querySelector('#map').style.width = '773px';
        dragMap.resize();
      });
      expect(await page.evaluate(() => dragMap.ctx.render._canvas.style.clipPath)).toBe('');
      await page.waitForFunction(
        () => dragMap.ctx.render._painter.frameComplete && !dragMap.ctx.render._pendingRender,
      );
      expect(await interior()).toBe(0);
      await page.evaluate(() => {
        dragMap.vertexEdit.disable();
        dragMap.dispose();
      });
    });
  });
}
