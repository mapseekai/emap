import { test, expect } from '@playwright/test';
import { allRenderers, startDisplay, closeDisplay } from './fixtures/native-scene.mjs';

for (const renderer of allRenderers)
  test(`${renderer}: 199 labeled points keep current coverage and hit membership during 90 navigation frames with 20 hidden overlays`, async ({
    page,
  }, info) => {
    test.setTimeout(info.project.name === 'webkit' ? 360_000 : 180_000);
    const requests = await startDisplay(page, renderer);
    await page.evaluate(async () => {
      const { add, feature, map, frame } = nativeScene;
      const points = Array.from({ length: 199 }, (_, i) =>
        feature('Point', [((i % 20) - 10) * 0.35, (Math.floor(i / 20) - 5) * 0.5], {
          caption: 'P' + i,
          group: i % 3,
        }),
      );
      const target = await add(
        'places',
        'circle',
        points,
        { 'circle-color': '#1188aa', 'circle-radius': 4 },
        {
          label: {
            field: 'caption',
            color: '#da2266',
            fontSize: 12,
            maxLabels: 199,
            allowOverlap: true,
            offset: [0, 12],
          },
        },
      );
      for (let i = 0; i < 20; i++)
        map.addLayer({
          id: 'hidden-' + i,
          source: 'places',
          'source-layer': target.dataLayerId,
          type: 'circle',
          layout: { visibility: 'none' },
          paint: { 'circle-radius': 10, 'circle-color': '#dd2222' },
        });
      await frame();
    });
    await expect.poll(() => requests.some((r) => r.range === '0-255')).toBe(true);
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const data = await nativeScene.pixels();
          let count = 0;
          for (let i = 0; i < data.length; i += 4)
            if (data[i] > data[i + 1] + 32 && data[i + 3] > 64) count++;
          return count;
        }),
      )
      .toBeGreaterThan(100);
    const report = await page.evaluate(async () => {
      const { map, sample, frame } = nativeScene;
      const origin = map.getCamera(),
        frames = [];
      const start = await frame();
      for (let i = 1; i <= 90; i++) {
        map.jumpTo({
          center: [origin.center[0] + 0.19 * Math.sin(i / 9), origin.center[1]],
          scale: origin.scale * (1 + i * 0.001),
        });
        const [marker] = await sample([[0, 0]]);
        const hits = map.queryFeatures(map.project(0, 0), 0);
        const stats = map.rendering.stats();
        frames.push({
          covered: marker[1] > 100 && marker[3] > 190,
          layers: hits.map((h) => h.layer.layerId),
          frame: stats.frames,
          initialBytes: stats.initialBytes,
          cpuMs: stats.cpuSubmitMs,
        });
      }
      map.jumpTo(origin);
      return { start, frames, settled: await frame() };
    });
    expect(report.frames).toHaveLength(90);
    for (const item of report.frames) {
      expect(item.covered).toBe(true);
      expect(item.layers).toEqual(['places']);
      if (renderer !== 'canvas2d') expect(item.initialBytes).toBe(report.start.initialBytes);
    }
    expect(report.settled.frames).toBeGreaterThanOrEqual(report.start.frames + 90);
    expect(requests.map((r) => r.range)).toEqual(['0-255']);
    await info.attach('native-navigation-samples', {
      body: JSON.stringify(report),
      contentType: 'application/json',
    });
    await closeDisplay(page);
  });
