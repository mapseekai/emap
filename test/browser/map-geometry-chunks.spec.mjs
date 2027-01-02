import { test, expect } from '@playwright/test';
import { devices, startDisplay, closeDisplay } from './fixtures/native-scene.mjs';
for (const renderer of devices) {
  test(`${renderer}: static chunk hits preserve holes, alpha and ordered chunks across pan, style and filter changes`, async ({
    page,
  }) => {
    await startDisplay(page, renderer);
    const report = await page.evaluate(async () => {
      const { map, add, feature, sampleSettled: sample, frame, pan } = nativeScene;
      const cells = Array.from({ length: 18000 }, (_, i) => {
        const x = (i % 180) * 0.04 - 3.6,
          y = Math.floor(i / 180) * 0.04 - 2;
        const ring = (dx, size) => [
          [x + dx, y + dx],
          [x + dx + size, y + dx],
          [x + dx + size, y + dx + size],
          [x + dx, y + dx + size],
          [x + dx, y + dx],
        ];
        return feature('Polygon', [ring(0, 0.039), ring(0.012, 0.014)], { category: 'district' });
      });
      await add('blocks', 'fill', cells, {
        'fill-color': '#d12244',
        'fill-opacity': 0.6,
        'line-width': 0,
      });
      // Five pixels per cell keeps the entire sampled pixel inside each hole, including MSAA subsamples.
      map.jumpTo({ center: [0, 0], scale: 125 });
      const probes = [
        [0.019, 0.019],
        [0.006, 0.006],
        [2.019, -1.981],
        [2.006, -1.994],
      ];
      const original = await sample(probes),
        first = map.rendering.stats();
      const panStats = await pan(5, 0);
      map.setPaintProperty('blocks', 'fill-color', '#22dd44');
      const recolored = await sample(probes),
        colorStats = map.rendering.stats();
      map.setFilter('blocks', ['==', ['get', 'category'], 'missing']);
      const gone = await sample(probes);
      const hidden = map.queryFeatures(map.project(0.006, 0.006), 0);
      map.setFilter('blocks');
      await pan(-5, 0);
      await frame();
      const restored = await sample(probes);
      return { original, first, panStats, colorStats, recolored, gone, hidden, restored };
    });
    expect(report.original.map((p) => p[3])).toEqual([0, 153, 0, 153]);
    expect(report.original[1][0]).toBeGreaterThan(170);
    expect(report.recolored[1][1]).toBeGreaterThan(170);
    expect(report.first.initialBytes).toBeGreaterThan(0);
    expect(report.panStats.initialBytes).toBe(report.first.initialBytes);
    expect(report.colorStats.initialBytes).toBe(report.first.initialBytes);
    expect(report.gone.every((p) => p[3] === 0)).toBe(true);
    expect(report.hidden).toEqual([]);
    expect(report.restored.map((p) => p[3])).toEqual([0, 153, 0, 153]);
    await closeDisplay(page);
  });
  test(`${renderer}: screen path and full-detail variants do not change raw picks or resurrect removed chunks`, async ({
    page,
  }) => {
    await startDisplay(page, renderer);
    const result = await page.evaluate(async () => {
      const { map, add, sample, frame } = nativeScene;
      const coordinates = Array.from({ length: 100001 }, (_, i) => [
        -3 + (i / 100000) * 6,
        1 + Math.sin((i * Math.PI) / 5000) * 0.25,
      ]);
      await add(
        'route',
        'line',
        { type: 'LineString', coordinates },
        { 'line-color': '#2266dd', 'line-width': 4 },
      );
      const exact = await sample([[0, 1]]);
      map.setGeometryLod({ pixelTolerance: 0.75 });
      map.setScreenPathFiltering(true);
      const filtered = await sample([[0, 1]]);
      const lod = map.geometryStats('route');
      const hits = map.queryFeatures(map.project(...coordinates[50000]), 0);
      map.setScreenPathFiltering(false).setGeometryLod(false);
      await frame();
      const restored = map.geometryStats('route');
      map.removeLayer('route');
      await map.removeSource('route');
      const gone = await sample([[0, 1]]);
      return { lod, restored, hits, filtered, exact, gone, stats: map.rendering.stats() };
    });
    expect(result.exact[0][2]).toBeGreaterThan(170);
    expect(result.filtered[0][2]).toBeGreaterThan(170);
    expect(result.lod.displayed).toBeLessThan(result.lod.original);
    expect(result.hits).toHaveLength(1);
    expect(result.restored.original).toBe(result.restored.displayed);
    expect(result.gone[0][3]).toBe(0);
    expect(result.stats.residentBytes).toBe(0);
    await closeDisplay(page);
  });
  test(`${renderer}: overlapping point batches preserve source order across device recovery`, async ({
    page,
  }) => {
    await startDisplay(page, renderer);
    const result = await page.evaluate(async () => {
      const { add, map, feature, sample } = nativeScene;
      const points = Array.from({ length: 50000 }, (_, i) =>
        feature('Point', [(i % 100) / 20 - 2, (Math.floor(i / 100) % 80) / 20 - 2], { top: false }),
      );
      points.push(feature('Point', [0, 0], { top: true }));
      await add('markers', 'circle', points, {
        'circle-color': ['case', ['get', 'top'], '#00cc44', '#cc0044'],
        'circle-radius': 5,
      });
      const before = await sample([[0, 0]]);
      await map.rendering.recoverDevice();
      const recovered = await sample([[0, 0]]);
      return {
        before,
        recovered,
        feature: map.getProperties(map.queryFeatures(map.project(0, 0))[0].feature),
      };
    });
    expect(result.before[0][1]).toBeGreaterThan(160);
    expect(result.recovered).toEqual(result.before);
    expect(result.feature.top).toBe(true);
    await closeDisplay(page);
  });
  test(`${renderer}: one reverse arc crossing two device buffers retains dash phase and culls hidden ranges`, async ({
    page,
  }) => {
    await startDisplay(page, renderer);
    const result = await page.evaluate(async () => {
      const { map, add, frame, sampleSettled: sample } = nativeScene;
      await map.setDisplayCRS('EPSG:3857');
      map.setGeometryLod(false);
      map.jumpTo({ center: [0, 0], scale: 100 });
      const coords = Array.from({ length: 131073 }, (_, i) => [(65536 - i) * 0.02, 0]);
      await add(
        'reverse',
        'line',
        { type: 'LineString', coordinates: coords },
        {
          'line-color': '#ee3322',
          'line-dasharray': [12, 18],
          'line-width': 5,
        },
      );
      const probes = [-22, -12, -7, 0, 2, 13, 22, 32].map((x) => [-x / 100, 0]);
      const seam = await sample(probes);
      const {
        pathFrameCandidates: candidates,
        pathFrameSubmitted: submitted,
        initialBytes,
      } = await frame();
      const hits = map.queryFeatures(map.project(0, 0), 1).length;
      map.jumpTo({ center: [700, 0], scale: 100 });
      const panned = await frame();
      map.jumpTo({ center: [0, 0], scale: 100 });
      const returned = await sample(probes);
      return {
        seam,
        returned,
        hits,
        candidates,
        submitted,
        initialBytes,
        after: panned.initialBytes,
      };
    });
    expect(result.hits).toBe(1);
    expect(result.seam.map((p) => p[3] > 128)).toEqual([
      true,
      false,
      false,
      true,
      true,
      false,
      false,
      true,
    ]);
    expect(result.returned).toEqual(result.seam);
    expect(result.candidates).toBe(131072);
    expect(result.submitted).toBe(2048);
    expect(result.after).toBe(result.initialBytes);
    await closeDisplay(page);
  });
  test(`${renderer}: a large polygon stays closed with split indices and mixed outline windows`, async ({
    page,
  }) => {
    await startDisplay(page, renderer);
    const result = await page.evaluate(async () => {
      const { map, add, frame, sampleSettled: sample } = nativeScene;
      map.setGeometryLod(false);
      const n = 22500;
      const ring = Array.from({ length: n + 1 }, (_, i) => {
        const angle = ((i % n) * 2 * Math.PI) / n;
        return [2 * Math.cos(angle), 2 * Math.sin(angle)];
      });
      await add(
        'round',
        'fill',
        { type: 'Polygon', coordinates: [ring] },
        {
          'fill-color': '#0055dd',
          'line-color': '#ee3322',
          'line-width': 0,
        },
      );
      const probes = [
        [0, 0],
        [1, 1],
        [2.08, 0],
        [-1, -1],
      ];
      const plain = await sample(probes);
      const triangles = (await frame()).fillFrameSubmitted;
      map.setPaintProperty('round', 'line-width', 6);
      const mixed = await sample([
        ...probes,
        [2, 0],
        [0, 2],
        [-2, 0],
        [0, -2],
        [1.985, 0],
        [0, 1.985],
        [-1.985, 0],
        [0, -1.985],
      ]);
      const { fillFrameSubmitted: filled, pathFrameSubmitted: segments } = await frame();
      const hits = map.queryFeatures(map.project(0, 0), 1).length;
      map.jumpTo({ center: [0, 0], scale: 20000 });
      const inside = await sample([[0, 0]]);
      return { plain, mixed, inside, hits, segments, triangles, filled };
    });
    expect(result.hits).toBe(1);
    expect(result.triangles).toBe(22498);
    expect(result.filled).toBe(result.triangles);
    expect(result.segments).toBe(22500);
    expect(result.plain.map((p) => p[3])).toEqual([255, 255, 0, 255]);
    expect(result.mixed.slice(0, 4)).toEqual(result.plain);
    expect(result.mixed.slice(4).every(([r, , b]) => r > 180 && b < 100)).toBe(true);
    expect(result.inside).toEqual(result.plain.slice(0, 1));
    await closeDisplay(page);
  });
}
