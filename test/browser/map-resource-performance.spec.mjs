import { test, expect } from '@playwright/test';
import { devices, startDisplay, closeDisplay } from './fixtures/native-scene.mjs';

for (const renderer of devices)
  test(`${renderer}: static label pan keeps geometry allocations bounded, reports timing and frees all resources`, async ({
    page,
  }, info) => {
    test.setTimeout(120000);
    const requests = await startDisplay(page, renderer);
    const before = await page.evaluate(async () => {
      const { map, add, feature, frame } = nativeScene;
      map.rendering.enableTiming(true);
      const features = Array.from({ length: 150 }, (_, i) =>
        feature('Point', [(i % 15) * 0.4 - 2.8, Math.floor(i / 15) * 0.44 - 2], {
          name: 'Town ' + i,
        }),
      );
      await add(
        'cities',
        'circle',
        features,
        { 'circle-radius': 3, 'circle-color': '#236688' },
        { label: { field: 'name', fontSize: 12, color: '#552255', allowOverlap: true } },
      );
      await frame();
      return map.rendering.stats();
    });
    await expect.poll(() => requests.filter((r) => r.range === '0-255').length).toBe(1);
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const data = await nativeScene.pixels();
          let count = 0;
          for (let i = 0; i < data.length; i += 4)
            if (data[i] > data[i + 1] + 16 && data[i + 2] > data[i + 1] + 16 && data[i + 3] > 30)
              count++;
          return count;
        }),
      )
      .toBeGreaterThan(150);
    const measure = await page.evaluate(async () => {
      const { map, frame, pan, sample } = nativeScene;
      const warm = await frame();
      const samples = [];
      for (let step = 0; step < 20; step++) samples.push(await pan(step % 2 === 0 ? 1 : -1, 0));
      for (let i = 0; i < 90; i++) {
        map.setPaintProperty('cities', 'circle-color', `rgb(${120 + i},23,79)`);
        await frame();
      }
      const after = await frame();
      const completion = await map.rendering.probeCompletion();
      const [changed] = await sample([[-2.8, -2]]);
      return { warm, samples, after, completion, changed };
    });
    expect(measure.samples).toHaveLength(20);
    expect(measure.warm.initialBytes).toBeGreaterThan(0);
    expect(
      measure.samples.every(
        (s) =>
          s.initialBytes === measure.warm.initialBytes &&
          s.residentBytes === measure.warm.residentBytes,
      ),
    ).toBe(true);
    expect(measure.changed[0]).toBeGreaterThan(160);
    expect(measure.after.frames - before.frames).toBeGreaterThanOrEqual(110);
    expect(measure.after.initialBytes).toBe(measure.warm.initialBytes);
    expect(measure.after.residentBytes).toBe(measure.warm.residentBytes);
    expect(requests.map((r) => r.range)).toEqual(['0-255']);
    expect(measure.after.cpuSubmitMs).toBeGreaterThanOrEqual(0);
    if (measure.after.timestampSupported)
      expect(
        measure.after.gpuTimings.length + measure.after.gpuTimingFailures.length,
      ).toBeGreaterThan(0);
    await info.attach('renderer-navigation-measurements', {
      body: JSON.stringify(measure),
      contentType: 'application/json',
    });
    await closeDisplay(page);
  });
