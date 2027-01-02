import { test, expect } from '@playwright/test';
import { allRenderers, devices, startDisplay, closeDisplay } from './fixtures/native-scene.mjs';

for (const renderer of devices) {
  test(`${renderer} repeated commands preserve blend order, symbols, fractional widths, filters and retirement`, async ({
    page,
  }) => {
    const requests = await startDisplay(page, renderer);
    const result = await page.evaluate(async () => {
      const { map, add, feature, frame, sampleSettled: sample, pan } = nativeScene;
      await add(
        'bottom',
        'fill',
        {
          type: 'Polygon',
          coordinates: [
            [
              [-3, -2],
              [3, -2],
              [3, 2],
              [-3, 2],
              [-3, -2],
            ],
          ],
        },
        { 'line-width': 0, 'fill-color': '#0055dd', 'fill-opacity': 0.7 },
      );
      await add(
        'outline',
        'line',
        {
          type: 'LineString',
          coordinates: [
            [-2, -1],
            [0, 1],
            [2, -1],
          ],
        },
        { 'line-color': '#cc2211', 'line-width': 2.75, 'line-opacity': 0.8 },
      );
      const rows = Array.from({ length: 1800 }, (_, i) =>
        feature('Point', [((i % 60) - 30) * 0.1, (Math.floor(i / 60) - 15) * 0.1], {
          group: i % 2,
        }),
      );
      await add('poi', 'circle', rows, {
        'circle-radius': 3,
        'circle-color': '#22ee66',
        'circle-opacity': 0.8,
      });
      const points = [
        [-2, -1],
        [0.1, 0],
        [0.05, 0.05],
        [0, 0],
        [0, 1],
        [-2.8, -1.95],
      ];
      const original = await sample(points),
        before = map.rendering.stats();
      await pan(20, 0);
      await pan(-20, 0);
      const restored = await sample(points),
        warm = map.rendering.stats();
      map.setFilter('poi', ['==', ['get', 'group'], 0]);
      const filtered = await sample(points);
      map.setFilter('poi');
      const again = await sample(points);
      map.removeLayer('poi');
      await map.removeSource('poi');
      const removed = await sample(points),
        retired = map.rendering.stats();
      await frame();
      await frame();
      const settled = map.rendering.stats();
      map.moveLayer('bottom');
      const reordered = await sample(points);
      map.removeLayer('bottom');
      await map.removeSource('bottom');
      const alone = await sample(points);
      return {
        original,
        before,
        restored,
        warm,
        filtered,
        again,
        removed,
        retired,
        settled,
        reordered,
        alone,
      };
    });
    expect(result.original[0][1]).toBeGreaterThan(130);
    expect(result.original[5][2]).toBeGreaterThan(130);
    expect(result.original[5][3]).toBeGreaterThan(150);
    expect(result.before.initialBytes).toBeGreaterThan(0);
    expect(result.warm.initialBytes).toBe(result.before.initialBytes);
    expect(result.warm.residentBytes).toBe(result.before.residentBytes);
    expect(result.restored).toEqual(result.original);
    expect(result.filtered[1]).not.toEqual(result.original[1]);
    expect(result.filtered[3]).toEqual(result.original[3]);
    expect(result.again).toEqual(result.original);
    expect(result.removed[3][2]).toBeGreaterThan(140);
    expect(result.retired.residentBytes).toBeLessThan(result.before.residentBytes);
    expect(result.settled.initialBytes).toBe(result.retired.initialBytes);
    expect(result.reordered[0]).not.toEqual(result.removed[0]);
    expect(result.alone[4][0]).toBeGreaterThan(140);
    expect(result.alone[5][3]).toBe(0);
    expect(requests).toEqual([]);
    await closeDisplay(page);
  });

  test(`${renderer} source membership, icon alpha and label commands survive resize, clearing and device recreation`, async ({
    page,
  }) => {
    const requests = await startDisplay(page, renderer);
    await page.evaluate(async () => {
      const { map, feature, add } = nativeScene;
      const icon =
        'data:image/svg+xml,' +
        encodeURIComponent(
          '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#00bb44"/></svg>',
        );
      await add(
        'markers',
        'circle',
        [feature('Point', [0, 0], { name: 'A' })],
        { 'circle-color': 'red', 'circle-radius': 6 },
        {
          icon: { url: icon, size: 32, opacity: 0.8 },
          label: { field: 'name', fontSize: 18, color: '#ff1177', offset: [0, 32] },
        },
      );
    });
    await expect
      .poll(() => page.evaluate(async () => (await nativeScene.sample([[0, 0]]))[0][1]))
      .toBeGreaterThan(125);
    await expect.poll(() => requests.length).toBe(1);
    const result = await page.evaluate(async () => {
      const { map, sample, container, pixels } = nativeScene;
      const count = async () => {
        let n = 0;
        const data = await pixels();
        for (let i = 0; i < data.length; i += 4)
          if (data[i] > data[i + 1] + 32 && data[i + 3] > 20) n++;
        return n;
      };
      container.style.width = '716px';
      map.resize();
      const icon = await sample([
        [0, 0],
        [0.5, 0.5],
      ]);
      await map.rendering.recoverDevice();
      const restored = await sample([
        [0, 0],
        [0.5, 0.5],
      ]);
      const labels = await count();
      map.setLabel('markers');
      const noLabel = await count();
      map.applyStyle('markers', { ...map.getLayer('markers'), icon: undefined });
      const [ordinary] = await sample([[0, 0]]);
      return { icon, restored, ordinary, labels, noLabel, stats: map.rendering.stats() };
    });
    expect(result.labels).toBeGreaterThan(15);
    expect(result.noLabel).toBe(0);
    expect(result.icon).toEqual(result.restored);
    expect(result.icon[1][3]).toBe(0);
    expect(result.ordinary[0]).toBeGreaterThan(200);
    expect(result.stats.recoveries).toBe(1);
    await closeDisplay(page);
  });
}

for (const renderer of allRenderers) {
  test(`${renderer} draws arrow wings crossing the left edge for constant and per-feature patterns`, async ({
    page,
  }) => {
    await startDisplay(page, renderer);
    const result = await page.evaluate(async () => {
      const { add, feature, map, pixels, container } = nativeScene;
      const counts = [];
      for (const pattern of ['arrow-dot', ['get', 'pattern']]) {
        await add(
          'edge',
          'line',
          [
            feature(
              'LineString',
              [
                [-6, -1],
                [-6, 1],
              ],
              { pattern: 'solid' },
            ),
            feature(
              'LineString',
              [
                [-4.08, -1],
                [-4.08, 1],
              ],
              { pattern: 'arrow-dot' },
            ),
          ],
          {
            'line-dashstyle': pattern,
            'line-color': '#dd0011',
            'line-width': 2,
            'line-arrow-size': 32,
            'line-arrow-spacing': 64,
          },
        );
        map.jumpTo({ center: [0, 0], scale: 100 });
        const data = await pixels();
        const canvas = container.querySelector('canvas[data-renderer]');
        let count = 0;
        for (let y = 0; y < canvas.height; y++)
          for (let x = 0; x < 6; x++) {
            const offset = 4 * (y * canvas.width + x);
            if (data[offset] > data[offset + 1] + 64 && data[offset + 3] > 80) count++;
          }
        counts.push(count);
        map.removeLayer('edge');
        await map.removeSource('edge');
      }
      return counts;
    });
    expect(result[0]).toBeGreaterThan(8);
    expect(result[1]).toBe(result[0]);
    await closeDisplay(page);
  });

  test(`${renderer} a later polygon covers earlier outlines at every chunk boundary`, async ({
    page,
  }) => {
    await startDisplay(page, renderer);
    const result = await page.evaluate(async () => {
      const { add, feature, map, sample } = nativeScene;
      const rectangle = (l, r) =>
        feature('Polygon', [
          [
            [l, -1],
            [r, -1],
            [r, 1],
            [l, 1],
            [l, -1],
          ],
        ]);
      const samples = [];
      for (const gap of [0, 1023]) {
        const padding = Array.from({ length: gap }, (_, i) => rectangle(7 + i, 7.25 + i));
        await add('overlap', 'fill', [rectangle(-2, 0), ...padding, rectangle(-1, 2)], {
          'fill-color': '#0000ff',
          'line-color': '#ff0000',
          'line-width': 10,
        });
        map.jumpTo({ center: [0, 0], scale: 100 });
        const opaque = await sample([
          [0, 0],
          [-1, 0],
        ]);
        map.applyStyle('overlap', {
          ...map.getLayer('overlap'),
          paint: {
            ...map.getLayer('overlap').paint,
            'fill-opacity': 0.5,
            'line-opacity': 1,
          },
        });
        const translucent = await sample([
          [0, 0],
          [-1, 0],
        ]);
        samples.push({ opaque, translucent });
        map.removeLayer('overlap');
        await map.removeSource('overlap');
      }
      return samples;
    });
    expect(result[0]).toEqual(result[1]);
    expect(result[0].opaque).toEqual([
      [0, 0, 255, 255],
      [255, 0, 0, 255],
    ]);
    expect(result[0].translucent[0][0]).toBeCloseTo(128, -1);
    expect(result[0].translucent[0][2]).toBeCloseTo(128, -1);
    expect(result[0].translucent[1]).toEqual([255, 0, 0, 255]);
    await closeDisplay(page);
  });

  test(`${renderer} marker interiors cover lower strokes and arrow outlines preserve polygon interiors`, async ({
    page,
  }) => {
    await startDisplay(page, renderer);
    const result = await page.evaluate(async () => {
      const { add, feature, map, sample } = nativeScene;
      const points = [];
      for (const shape of ['circle', 'square']) {
        await add('sites', 'circle', [feature('Point', [-0.25, 0]), feature('Point', [0, 0])], {
          'circle-radius': 25,
          'circle-color': '#0000ff',
          'circle-stroke-width': 6,
          'circle-stroke-color': '#ff0000',
          'circle-shape': shape,
        });
        map.jumpTo({ center: [0, 0], scale: 100 });
        points.push(
          await sample([
            [0, 0],
            [0.25, 0],
          ]),
        );
        map.removeLayer('sites');
        await map.removeSource('sites');
      }
      await add(
        'arrowBorder',
        'fill',
        feature('Polygon', [
          [
            [-1, -1],
            [1, -1],
            [1, 1],
            [-1, 1],
            [-1, -1],
          ],
        ]),
        {
          'line-dashstyle': 'arrow-dot',
          'line-color': '#ff0000',
          'line-width': 2,
          'fill-color': '#0000ff',
        },
      );
      map.jumpTo({ center: [0, 0], scale: 100 });
      const [center] = await sample([[0, 0]]);
      return { points, center };
    });
    expect(result.center).toEqual([0, 0, 255, 255]);
    for (const pair of result.points)
      expect(pair).toEqual([
        [0, 0, 255, 255],
        [255, 0, 0, 255],
      ]);
    await closeDisplay(page);
  });
}
