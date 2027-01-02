import { expect, test } from '@playwright/test';
import { allRenderers, startDisplay, closeDisplay } from './fixtures/native-scene.mjs';

const area = [
  [
    [-2, -1],
    [0, -1],
    [0, 1],
    [-2, 1],
    [-2, -1],
  ],
];
async function fixture(page, renderer, dense = false) {
  await startDisplay(page, renderer, { editor: true });
  await page.evaluate(
    async ({ area, dense }) => {
      const { map, feature, add, frame } = nativeScene;
      const paths = [
        feature('Polygon', area, { name: 'left' }),
        feature(
          'Polygon',
          [
            [
              [0, -1],
              [2, -1],
              [2, 1],
              [0, 1],
              [0, -1],
            ],
          ],
          { name: 'right' },
        ),
      ];
      if (dense)
        for (let i = 0; i < 10000; i++) {
          const x = 20 + (i % 100) * 0.01,
            y = 3 + Math.floor(i / 100) * 0.01;
          paths.push(
            feature(
              'Polygon',
              [
                [
                  [x, y],
                  [x + 0.009, y],
                  [x + 0.009, y + 0.009],
                  [x, y + 0.009],
                  [x, y],
                ],
              ],
              { name: 'offscreen' },
            ),
          );
        }
      nativeScene.target = await add('parcels', 'fill', paths, {
        'fill-color': '#4466cc',
        'fill-opacity': 0.66,
        'line-width': 2,
        'line-color': '#112244',
      });
      await add(
        'crossings',
        'line',
        [
          feature('LineString', [
            [-3, 1.75],
            [3, 2.5],
          ]),
          feature('LineString', [
            [-3, 2.5],
            [3, 1.75],
          ]),
        ],
        { 'line-color': '#da1166', 'line-opacity': 0.5, 'line-width': 12 },
      );
      await map.history.clear();
      map.editing.setTarget(nativeScene.target);
      map.tools.activate('vertex');
      await frame();
      nativeScene.read = () =>
        map.features
          .page(nativeScene.target, { limit: 2, geometry: true })
          .items.map(({ feature, geometry, properties }) => ({ feature, geometry, properties }));
      nativeScene.probes = [
        [-1, 0],
        [1, 0],
        [0, 2.125],
        [-3, -2],
      ];
    },
    { area, dense },
  );
}
for (const renderer of allRenderers) {
  for (const density of ['small', 'offscreen parcels']) {
    test(`${renderer}: pointer preview, cancel, commit, undo and redo preserve every unaffected pixel and both shared owners with ${density}`, async ({
      page,
    }) => {
      test.setTimeout(120000);
      await fixture(page, renderer, density !== 'small');
      const first = await page.evaluate(async () => {
        const { map, sample, probes, read } = nativeScene;
        const start = map.project(0, 1),
          end = map.project(0.55, 0.65);
        const before = await sample(probes);
        return {
          start,
          end,
          before,
          records: read(),
          stats: map.rendering.stats(),
          owners: map.topology.inspect(map.editing.nearestVertex(start).vertex).owners.length,
        };
      });
      expect(first.owners).toBe(2);
      expect(first.before[2][3]).toBeGreaterThan(120);
      const drag = async () => {
        await page.mouse.move(...first.start);
        await page.mouse.down();
        await page.mouse.move(...first.end, { steps: 8 });
        await expect.poll(() => page.evaluate(() => nativeScene.map.editing.previewing)).toBe(true);
      };
      await drag();
      const overlay = await page.evaluate(async () => {
        const { map, sample, probes, read, container } = nativeScene;
        const colors = await sample(probes);
        const overlays = [...container.querySelectorAll('canvas:not([data-renderer])')];
        const [x, y] = map.project(0.55, 0.65);
        const markers = await Promise.all(
          overlays.map(async (canvas) => {
            const data = await readCanvasPixels(canvas);
            const px = Math.round((x * canvas.width) / canvas.clientWidth);
            const py = Math.round((y * canvas.height) / canvas.clientHeight);
            return data[(py * canvas.width + px) * 4 + 3] > 10;
          }),
        );
        return {
          colors,
          state: read(),
          painted: markers.some(Boolean),
          canUndo: map.canUndo(),
        };
      });
      expect(overlay.colors).toEqual(first.before);
      expect(overlay.state).toEqual(first.records);
      expect(overlay.painted).toBe(true);
      expect(overlay.canUndo).toBe(false);
      await page.keyboard.press('Escape');
      await page.mouse.up();
      expect(await page.evaluate(() => nativeScene.map.editing.previewing)).toBe(false);
      expect(await page.evaluate(() => nativeScene.read())).toEqual(first.records);
      expect(await page.evaluate(() => nativeScene.map.canUndo())).toBe(false);
      await drag();
      await page.mouse.up();
      await expect.poll(() => page.evaluate(() => nativeScene.map.canUndo())).toBe(true);
      const commit = await page.evaluate(async () => {
        const { map, read, probes, sample } = nativeScene;
        const colors = await sample(probes);
        const nearest = map.editing.nearestVertex(map.project(0.55, 0.65));
        const owners = map.topology.inspect(nearest.vertex).owners;
        return {
          state: read(),
          colors,
          owners,
          stats: map.rendering.stats(),
          position: nearest.coordinate,
        };
      });
      expect(commit.owners).toHaveLength(2);
      expect(commit.colors).toEqual(first.before);
      expect(commit.position[0]).toBeCloseTo(0.55, 5);
      expect(commit.position[1]).toBeCloseTo(0.65, 5);
      for (let i = 0; i < 2; i++) {
        expect(commit.state[i].geometry).not.toEqual(first.records[i].geometry);
        expect(commit.state[i].properties).toEqual(first.records[i].properties);
        expect(commit.state[i].feature).toEqual(first.records[i].feature);
      }
      expect(await page.evaluate(() => nativeScene.map.undoAsync())).toBe(true);
      expect(await page.evaluate(() => nativeScene.read())).toEqual(first.records);
      expect(await page.evaluate(() => nativeScene.map.canUndo())).toBe(false);
      expect(await page.evaluate(() => nativeScene.map.redoAsync())).toBe(true);
      expect(await page.evaluate(() => nativeScene.read())).toEqual(commit.state);
      await closeDisplay(page);
    });
  }
  test(`${renderer}: DPR 1.5 overlay stays aligned through resize and disposal during a pending edit`, async ({
    browser,
  }, info) => {
    const context = await browser.newContext({
      baseURL: 'http://127.0.0.1:4173',
      deviceScaleFactor: 1.5,
    });
    try {
      const page = await context.newPage();
      await fixture(page, renderer);
      const result = await page.evaluate(async () => {
        const { map, frame, container, read } = nativeScene;
        const before = read(),
          vertex = map.editing.nearestVertex(map.project(0, 1));
        await map.editing.beginVertex(vertex);
        map.editing.preview([0.45, 0.65]);
        container.style.width = '811px';
        container.style.transform = 'translate(.25px,.75px)';
        map.resize();
        await frame();
        const canvas = container.querySelector('canvas[data-renderer]');
        const overlays = [...container.querySelectorAll('canvas:not([data-renderer])')];
        return {
          same: JSON.stringify(before) === JSON.stringify(read()),
          width: canvas.width,
          overlay: overlays.map((c) => [c.width, c.height]),
          size: [canvas.width, canvas.height],
          draft: map.editing.previewing,
        };
      });
      expect(result.same).toBe(true);
      expect(result.draft).toBe(true);
      expect(Math.abs(result.width - 811 * 1.5)).toBeLessThanOrEqual(1);
      expect(result.overlay).toContainEqual(result.size);
      await info.attach('draft', { body: await page.screenshot(), contentType: 'image/png' });
      await closeDisplay(page);
    } finally {
      await context.close();
    }
  });
}
