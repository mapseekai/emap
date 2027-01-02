import { test, expect } from '@playwright/test';
import { devices, startDisplay, closeDisplay } from './fixtures/native-scene.mjs';

for (const renderer of devices) {
  for (const [kind, shape] of [
    ['fill', 'Polygon'],
    ['line', 'LineString'],
    ['circle', 'Point'],
  ]) {
    test(`${renderer}: ${kind} style membership changes do not repaint surviving geometry twice or leave stale pixels`, async ({
      page,
    }) => {
      await startDisplay(page, renderer);
      const states = await page.evaluate(
        async ({ kind, shape }) => {
          const { map, add, feature, sample } = nativeScene;
          const box = (x, y) => [
            [x - 0.08, y - 0.08],
            [x + 0.08, y - 0.08],
            [x + 0.08, y + 0.08],
            [x - 0.08, y + 0.08],
            [x - 0.08, y - 0.08],
          ];
          const markers = Array.from({ length: 3000 }, (_, i) => {
            const x = ((i % 60) - 30) * 0.1,
              y = (Math.floor(i / 60) - 25) * 0.1;
            const coords =
              shape === 'Point'
                ? [x, y]
                : shape === 'Polygon'
                  ? [box(x, y)]
                  : [
                      [x - 0.045, y],
                      [x + 0.045, y],
                    ];
            return feature(shape, coords, { kind: i % 2 ? 'drop' : 'retain' });
          });
          const paint = {
            [kind + '-color']: '#2266dd',
            [kind + '-opacity']: 0.5,
            ...(kind === 'fill'
              ? { 'line-width': 0 }
              : kind === 'line'
                ? { 'line-width': 4 }
                : { 'circle-radius': 4 }),
          };
          await add('scene', kind, markers, paint);
          const coords = [
              [0, 0],
              [0.1, 0],
            ],
            original = await sample(coords);
          const values = [];
          for (let step = 0; step < 4; step++) {
            map.setFilter('scene', ['==', ['get', 'kind'], 'retain']);
            const filtered = await sample(coords);
            const hidden = map.queryFeatures(map.project(0.1, 0), 0);
            map.setFilter('scene');
            const restored = await sample(coords);
            values.push({ filtered, restored, hidden });
          }
          return { original, values };
        },
        { kind, shape },
      );
      for (const state of states.values) {
        expect(state.filtered[0][3]).toBeGreaterThan(115);
        expect(state.filtered[0]).toEqual(states.original[0]);
        expect(state.filtered[1][3]).toBe(0);
        expect(state.restored).toEqual(states.original);
        expect(state.hidden).toHaveLength(0);
      }
      await closeDisplay(page);
    });
  }

  test(`${renderer}: first accepted frame during navigation presents the latest camera, including shared edges and translucent neighbors`, async ({
    page,
  }) => {
    await startDisplay(page, renderer, { editor: true });
    const report = await page.evaluate(async () => {
      const { add, feature, map, sample, frame } = nativeScene;
      const ring = (x, y) => [
        [x, y],
        [x + 1, y],
        [x + 1, y + 1],
        [x, y + 1],
        [x, y],
      ];
      const records = Array.from({ length: 20000 }, (_, i) =>
        feature('Polygon', [ring((i % 200) - 100, Math.floor(i / 200) - 50)], { name: i }),
      );
      const features = await add('area', 'fill', records, {
        'fill-color': '#d6284d',
        'fill-opacity': 0.5,
        'line-color': '#112244',
        'line-width': 3,
      });
      map.jumpTo({ center: [20, 12], scale: 52 });
      const pixels = await sample([
        [20.5, 12.5],
        [21, 12.5],
        [21.5, 12.5],
      ]);
      const hit = map.queryFeatures(map.project(20.5, 12.5), 0)[0];
      const before = map.rendering.stats();
      await map.mutation.apply({
        base: [map.mutation.snapshot(features)],
        changes: [{ type: 'feature.delete', target: hit.feature }],
      });
      const removed = await sample([
        [20.5, 12.5],
        [21.5, 12.5],
      ]);
      await map.undoAsync();
      const restored = await sample([
        [20.5, 12.5],
        [21.5, 12.5],
      ]);
      map.setPaintProperty('area', 'line-color', 'none');
      const borderless = await sample([[21, 12.5]]);
      // All pixel probes above use the first frame. Drain scheduled work only for the idle check.
      const deadline = performance.now() + 15000;
      let controls = await frame();
      while (controls.pending || controls.geometryPending) {
        if (performance.now() >= deadline) throw new Error('Visible geometry did not reach idle');
        await new Promise(requestAnimationFrame);
        controls = map.rendering.stats();
      }
      return { pixels, removed, restored, borderless, controls, before };
    });
    expect(report.pixels[0][3]).toBeCloseTo(128, -1);
    expect(report.pixels[2]).toEqual(report.pixels[0]);
    expect(report.pixels[1][0]).toBeLessThan(50);
    expect(report.removed[0][3]).toBe(0);
    expect(report.removed[1]).toEqual(report.pixels[2]);
    expect(report.restored).toEqual([report.pixels[0], report.pixels[2]]);
    expect(report.borderless[0][0]).toBeGreaterThan(160);
    expect(report.controls.frames).toBeGreaterThan(report.before.frames);
    expect(report.controls.pending).toBe(0);
    await closeDisplay(page);
  });

  test(`${renderer}: a dense multipart fill keeps disjoint shells and holes across source refresh, gestures and exact detail`, async ({
    page,
  }) => {
    await startDisplay(page, renderer);
    const first = await page.evaluate(async () => {
      const { map, add, sampleSettled: sample, pan } = nativeScene;
      const segments = Array.from({ length: 12000 }, (_, i) => {
        const x = (i % 120) * 0.05 - 3,
          y = Math.floor(i / 120) * 0.05 - 2.5;
        return [
          [
            [x, y],
            [x + 0.048, y],
            [x + 0.048, y + 0.048],
            [x, y + 0.048],
            [x, y],
          ],
        ];
      });
      await add(
        'areas',
        'fill',
        { type: 'MultiPolygon', coordinates: segments },
        { 'line-width': 0, 'fill-color': '#2277cc' },
      );
      map.jumpTo({ center: [0.025, 0.025], scale: 700 });
      const probes = [
        [0.025, 0.025],
        [-0.025, -0.025],
      ];
      const original = await sample(probes);
      const cached = map.rendering.stats();
      await pan(20, 10);
      const shifted = await sample(probes);
      const warm = map.rendering.stats();
      map.setScreenPathFiltering(true);
      map.setGeometryLod({ pixelTolerance: 1 });
      const reduced = await sample(probes);
      return { original, cached, warm, shifted, reduced };
    });
    expect(first.original.every((p) => p[2] > 150)).toBe(true);
    expect(first.shifted).toEqual(first.original);
    expect(first.reduced).toEqual(first.original);
    expect(first.warm.initialBytes).toBe(first.cached.initialBytes);
    expect(first.warm.residentBytes).toBe(first.cached.residentBytes);
    await closeDisplay(page);
  });
}
