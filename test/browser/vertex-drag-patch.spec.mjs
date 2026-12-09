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

async function install(page, renderer) {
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
  await page.evaluate(async (backend) => {
    const map = (window.dragMap = await emap.Emap.create({
      container: document.querySelector('#map'),
      renderer: backend,
    }));
    const add = async (id, filename, data) => {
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
  }, renderer);
  await page.waitForFunction(() => dragMap.ctx.render._painter.frameComplete !== false);
}

async function xy(page, point) {
  return page.evaluate(([x, y]) => dragMap.getTransform().project(x, y), point);
}
async function pixels(page) {
  const points = await page.evaluate(
    (ps) => ps.map((p) => dragMap.getTransform().project(...p)),
    probes,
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
      await page.waitForFunction(() => dragMap.ctx.render._canvas.style.clipPath);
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
      await page.waitForFunction(() => dragMap.ctx.render._canvas.style.clipPath);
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
      const result = await page.evaluate((action) => {
        const map = dragMap,
          h = map.vertexEdit;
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
