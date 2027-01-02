import { test, expect } from '@playwright/test';
import { devices } from './fixtures/native-scene.mjs';
import { installCanvasReadback } from './fixtures/canvas-readback.mjs';
import { observeDeviceLoss } from './fixtures/device-loss.mjs';

for (const renderer of devices) {
  test(`${renderer} isolates device loss and evictions while two maps edit the same boundary`, async ({
    page,
  }) => {
    await installCanvasReadback(page);
    await page.goto('/mapseekai/emap/examples/luma-benchmark/?parameters=open');
    await page.waitForFunction(() => window.lumaBenchmark?.state === 'idle');
    await page.evaluate(async () => {
      await lumaBenchmark.dispose();
      document.body.replaceChildren();
    });
    const result = await page.evaluate(observeDeviceLoss, renderer);
    const hits = ['C', 'B', 'A'];
    expect(result.initial).toEqual([true, 400 * 240 * 4, hits, hits]);
    expect(result.painted).toBeGreaterThan(0);
    expect(result.lost).toMatchObject({ hits: [], peer: hits });
    if (renderer === 'webgl2') {
      expect(result.lost).toMatchObject({ submits: 0, announced: 0, peerPixels: true });
      expect(result.errors).toEqual([expect.stringContaining('WebGL context lost')]);
    } else {
      expect(result.errors).toEqual([]);
    }
    const [both, lost, recovered, moved] = result.stages;
    expect(lost.maps[0].pending).toBeGreaterThan(0);
    expect(lost.maps[1].pending).toBe(0);
    for (const {
      maps: [subject, peer],
    } of [both, recovered, moved]) {
      expect(subject).toMatchObject({ pending: 0, residentBytes: 0, liveBufferBytes: 0 });
      expect(subject.evictions).toBeGreaterThan(0);
      expect(subject.peakResidentBytes).toBeGreaterThan(1);
      expect(peer.residentBytes).toBeGreaterThan(1);
      expect(peer.evictions).toBe(0);
    }
    expect(result.recovered).toEqual([true, true, hits, hits]);
    expect(result.edited).toEqual([true, true, hits, hits, ['A']]);
    expect(result.retired).toEqual([0, 0, 0]);
    expect(result.undo).toBe(true);
    expect(result.redo).toBe(true);
    expect(result.closed).toBe(0);
  });
}
