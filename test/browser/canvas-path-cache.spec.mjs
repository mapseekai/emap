import { test, expect } from '@playwright/test';
import { startDisplay, closeDisplay } from './fixtures/native-scene.mjs';
for (const dpr of [1, 1.25, 2])
  test(`Canvas native column replay, contrast and invalidations at DPR ${dpr}`, async ({
    browser,
  }, info) => {
    const context = await browser.newContext({
      baseURL: 'http://127.0.0.1:4173',
      viewport: { width: 880, height: 640 },
      deviceScaleFactor: dpr,
    });
    try {
      const page = await context.newPage();
      await startDisplay(page, 'canvas2d');
      const report = await page.evaluate(async () => {
        const { map, add, feature, frame, pixels } = nativeScene;
        const cells = Array.from({ length: 3000 }, (_, i) => {
          const x = (i % 60) * 0.1 - 3,
            y = Math.floor(i / 60) * 0.1 - 2.5;
          const shell = (a, b, n) => [
            [a, b],
            [a + n, b],
            [a + n, b + n],
            [a, b + n],
            [a, b],
          ];
          return feature(
            'MultiPolygon',
            [[shell(x, y, 0.075), shell(x + 0.025, y + 0.025, 0.024)], [shell(x + 0.08, y, 0.014)]],
            { group: i % 2 },
          );
        });
        await add('fills', 'fill', cells, {
          'fill-color': '#307bd8',
          'fill-opacity': 0.6,
          'line-width': 0,
        });
        const hash = async () => {
          const data = await pixels();
          return {
            painted: data.filter((value, i) => i % 4 === 3 && value > 10).length,
            hash: [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))],
          };
        };
        const original = await hash(),
          same = await hash(),
          initial = map.getCamera();
        map.jumpTo({ center: [0.13, -0.21], scale: 111.23 });
        const moved = await hash();
        map.jumpTo(initial);
        const restored = await hash();
        map.setPaintProperty('fills', 'fill-color', '#ef2266');
        const paint = await hash();
        map.setFilter('fills', ['==', ['get', 'group'], 0]);
        const filter = await hash();
        map.setFilter('fills');
        const all = await hash();
        map.removeLayer('fills');
        await map.removeSource('fills');
        const empty = await hash();
        await frame();
        return {
          original,
          same,
          moved,
          restored,
          paint,
          filter,
          all,
          empty,
          dpr: containerWidth(),
          stats: map.rendering.stats(),
        };
        function containerWidth() {
          return map.getContainer().querySelector('canvas[data-renderer]').width / 800;
        }
      });
      expect(report.dpr).toBeCloseTo(dpr);
      expect(report.original.painted).toBeGreaterThan(10000);
      expect(report.same).toEqual(report.original);
      expect(report.moved.hash).not.toEqual(report.original.hash);
      expect(report.restored).toEqual(report.original);
      expect(report.paint.hash).not.toEqual(report.original.hash);
      expect(report.filter.painted).toBeLessThan(report.paint.painted);
      expect(report.filter.painted).toBeGreaterThan(5000);
      expect(report.all).toEqual(report.paint);
      expect(report.empty.painted).toBe(0);
      await info.attach('native-canvas', {
        body: JSON.stringify(report),
        contentType: 'application/json',
      });
      await closeDisplay(page);
    } finally {
      await context.close();
    }
  });
