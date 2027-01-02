import { test, expect } from '@playwright/test';
import { allRenderers, startDisplay, closeDisplay } from './fixtures/native-scene.mjs';
for (const renderer of allRenderers)
  for (const ratio of [1, 2])
    test(`${renderer}: line widths, DPR ${ratio}, long paths, split coordinates, caps and alpha barriers survive camera changes`, async ({
      browser,
    }, info) => {
      const context = await browser.newContext({
        baseURL: 'http://127.0.0.1:4173',
        viewport: { width: 940, height: 680 },
        deviceScaleFactor: ratio,
      });
      try {
        const page = await context.newPage();
        await startDisplay(page, renderer);
        const result = await page.evaluate(async () => {
          const { map, add, feature, frame, sample, pixels, container } = nativeScene;
          await map.setDisplayCRS('EPSG:3857');
          const offset = 17800001.123456789;
          const local = (x, y) => [offset + x, offset + y];
          map.jumpTo({ center: local(0, 0), scale: 100 });
          const line = Array.from({ length: 8001 }, (_, i) => local((i - 4000) * 0.0008, 0));
          await add(
            'street',
            'line',
            [
              feature('LineString', line, { rank: 1 }),
              feature('LineString', [local(-2, 1), local(0, 2), local(2, 1)], { rank: 2 }),
            ],
            { 'line-color': '#1155dd', 'line-width': 6, 'line-opacity': 0.5 },
          );
          const probes = [local(0, 0), local(-3.2, 0), local(3.2, 0), local(0, 2), local(0, 0.07)];
          const initial = await sample(probes);
          const data = await pixels(),
            canvas = container.querySelector('canvas[data-renderer]');
          const dpr = canvas.height / 600;
          let thick = 0;
          for (let y = Math.floor(280 * dpr); y < 320 * dpr; y++)
            if (data[4 * (y * canvas.width + Math.floor(400 * dpr)) + 3] > 40) thick++;
          const start = map.getCamera();
          const baseline = map.rendering.stats();
          map.jumpTo({ center: local(0.00025, 0), scale: 100000 });
          const high = await sample([local(0.00025, 0), local(0.00025, 0.00008)]);
          map.setFilter('street', ['==', ['get', 'rank'], 2]);
          const filtered = await sample([local(0.00025, 0)]);
          map.setFilter('street');
          map.jumpTo(start);
          const restored = await sample(probes);
          await add(
            'barrier',
            'circle',
            { type: 'Point', coordinates: local(0, 0) },
            { 'circle-color': '#f16633', 'circle-radius': 7 },
          );
          map.addLayer({
            id: 'over',
            source: 'street',
            type: 'line',
            paint: { 'line-color': '#11cc33', 'line-opacity': 0.5, 'line-width': 4 },
          });
          const ordered = await sample([local(0, 0), local(0, 0.1)]);
          map.setLayerVisibility('over', false);
          const clear = await sample([local(0, 0)]);
          map.setPaintProperty('street', 'line-width', 10);
          map.setGeometryLod({ pixelTolerance: 1.5 }).setScreenPathFiltering(true);
          const simplified = await sample(probes);
          return {
            dpr,
            thick,
            baseline,
            initial,
            high,
            restored,
            filtered,
            ordered,
            clear,
            simplified,
            done: await frame(),
          };
        });
        expect(result.dpr).toBe(ratio);
        expect(Math.abs(result.thick - 6 * ratio)).toBeLessThanOrEqual(2);
        for (const point of result.initial.slice(0, 4)) expect(point[2]).toBeGreaterThan(150);
        expect(result.initial[0][3]).toBeCloseTo(128, -1);
        expect(result.initial[4][3]).toBe(0);
        expect(result.high[0][2]).toBeGreaterThan(160);
        expect(result.high[1][3]).toBe(0);
        expect(result.filtered[0][3]).toBe(0);
        expect(result.restored).toEqual(result.initial);
        expect(result.ordered[0][1]).toBeGreaterThan(result.clear[0][1]);
        expect(result.ordered[0][3]).toBe(255);
        expect(result.ordered[1][3]).toBe(0);
        expect(result.simplified[1][2]).toBeGreaterThan(150);
        expect(result.simplified[3][2]).toBeGreaterThan(150);
        await info.attach('stroke-composition', {
          body: JSON.stringify(result),
          contentType: 'application/json',
        });
        await closeDisplay(page);
      } finally {
        await context.close();
      }
    });

for (const renderer of allRenderers)
  test(`${renderer}: a shared line keeps opposing dash phases over a solid base`, async ({
    page,
  }) => {
    await startDisplay(page, renderer);
    const result = await page.evaluate(async () => {
      const { map, add, feature, sample, frame } = nativeScene;
      const coords = [
        [-2, 0],
        [-1.25, 0],
        [2.11, 0],
      ];
      const paint = { 'line-width': 6, 'line-color': '#1155dd' };
      const points = [5, 19, 79, 95, 199, 215].map((x) => [-2 + x / 100, 0]);
      const target = await add('outbound', 'line', [feature('LineString', coords)], paint);
      const base = await sample(points);
      map.addLayer({
        id: 'pattern',
        source: 'outbound',
        'source-layer': target.dataLayerId,
        type: 'line',
        paint: { ...paint, 'line-color': '#ee3322', 'line-dasharray': [12, 18] },
      });
      const forward = await sample(points);
      const warm = await frame();
      const repeated = await sample(points);
      const reused = await frame();
      map.setLayerVisibility('pattern', false);
      await add('inbound', 'line', [feature('LineString', [...coords].reverse())], {
        ...paint,
        'line-color': '#ee3322',
        'line-dasharray': [12, 18],
      });
      const reverse = await sample(points);
      map.setLayerVisibility('inbound', false);
      map.setLayerVisibility('pattern', true);
      map.setPaintProperty('pattern', 'line-dasharray', [12, 18]);
      const restored = await sample(points);
      return {
        base,
        forward,
        repeated,
        reverse,
        restored,
        initial: warm.initialBytes,
        current: reused.initialBytes,
      };
    });
    const colors = (values) =>
      values
        .map(([red, , blue, alpha]) =>
          alpha === 255 && red > 200 ? 'R' : alpha === 255 && blue > 200 ? 'B' : '?',
        )
        .join('');
    expect(colors(result.base)).toBe('BBBBBB');
    expect(colors(result.forward)).toBe('RBBRBR');
    expect(colors(result.reverse)).toBe('BRRBRB');
    expect(result.repeated).toEqual(result.forward);
    expect(result.restored).toEqual(result.forward);
    if (renderer !== 'canvas2d') {
      expect(result.initial).toBeGreaterThan(0);
      expect(result.current).toBe(result.initial);
    }
    await closeDisplay(page);
  });
