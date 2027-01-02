import { test, expect } from '@playwright/test';
import { allRenderers } from './fixtures/native-scene.mjs';
import { installCanvasReadback } from './fixtures/canvas-readback.mjs';
import { observeMixedCommit } from './fixtures/mixed-commit.mjs';

for (const renderer of allRenderers) {
  test(`${renderer} refreshes both sides of a transaction in two storage and display CRSs`, async ({
    page,
  }) => {
    await installCanvasReadback(page);
    await page.goto('/mapseekai/emap/examples/luma-benchmark/?parameters=open');
    await page.waitForFunction(() => window.lumaBenchmark?.state === 'idle');
    await page.evaluate(() => lumaBenchmark.dispose());
    const { commits, frames, canvases, errors } = await page.evaluate(observeMixedCommit, renderer);
    expect(errors).toEqual([]);
    expect(canvases).toBe(0);
    const changes = [
      ['EPSG:3857', [11354588.061, 3503549.844], [11354588.061, 3763310.627]],
      ['EPSG:4490', [100, 30], [100, 32]],
    ];
    expect(commits).toEqual(
      ['local', 'undo', 'redo'].map((origin) => ({
        origin,
        extents: changes.map(([crs, a, b]) => {
          const [from, to] = origin === 'undo' ? [b, a] : [a, b];
          return [crs, [...from, ...from], crs, [...to, ...to]];
        }),
      })),
    );
    expect(frames).toHaveLength(4);
    for (const [i, { scan, pixels }] of frames.entries()) {
      const old = [['degrees'], ['meters'], [], []];
      expect(scan).toEqual(i % 2 ? [[], [], ['degrees'], ['meters']] : old);
      const expected = scan.map((hits) => ({ red: hits.length === 1, hits }));
      expect(pixels).toEqual([expected, expected]);
    }
  });
}
