import { nativeWorker } from './fixtures/native-worker.mjs';
import { test, expect } from '@playwright/test';
import { serveGeoTIFF } from './fixtures/geotiff-entry.mjs';

test('native reader cache reports and trimming preserve pixels and release resident leases', async ({
  page,
}) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('requestfailed', (request) =>
    errors.push(`${request.url()}: ${request.failure()?.errorText}`),
  );
  await serveGeoTIFF(page);
  await page.goto('/mapseekai/emap/examples/luma-benchmark/?parameters=open');
  await page.waitForFunction(() => window.lumaBenchmark?.state === 'idle');
  const result = await page.evaluate(async () => {
    const { openGeoTIFF } = await import('../emap-geotiff.mjs');
    const runtime = emap.createEmapWorkerRuntime({
      urls: {
        geotiff: new URL('../emap-geotiff-worker.js', location.href).href,
      },
    });
    let source;
    try {
      const blob = await (await fetch('../fixtures/example-geotiff.tif')).blob();
      source = await openGeoTIFF(new File([blob], 'example-geotiff.tif'), {
        workerRuntime: runtime,
        workerCount: 1,
      });
      const request = { level: 0, window: [0, 0, 32, 32], samples: [0] };
      const before = await source.readWindow(request);
      await source.readWindow(request);
      const warm = runtime.diagnostics().pools.find((pool) => pool.name === 'geotiff');
      const trim = await runtime.trim({
        pool: 'geotiff',
        workersPerPool: 1,
        cacheBytesPerWorker: 128 * 1024 ** 2,
        reclaimSessions: false,
      });
      const shrunk = runtime.diagnostics().pools.find((pool) => pool.name === 'geotiff');
      const after = await source.readWindow(request);
      source.dispose();
      await source.settled;
      return {
        hits: warm.resourceCacheStats.hits,
        misses: warm.resourceCacheStats.misses,
        warmBytes: warm.resources.reduce((sum, r) => sum + r.usedBytes, 0),
        shrunkBytes: shrunk.resources.reduce((sum, r) => sum + r.usedBytes, 0),
        trimFailures: trim.failures,
        equal: before.data.every((band, i) => band.every((v, j) => v === after.data[i][j])),
        workers: runtime.stats.workers,
        resources: runtime.stats.resourceLeases,
        resident: runtime.stats.reserved.residentBytes,
      };
    } finally {
      source?.dispose();
      await source?.settled;
      await runtime.dispose();
    }
  });
  expect(result.hits).toBeGreaterThan(0);
  expect(result.misses).toBeGreaterThan(0);
  expect(result.warmBytes).toBeGreaterThan(0);
  expect(result).toMatchObject({
    shrunkBytes: 0,
    trimFailures: [],
    equal: true,
    workers: 0,
    resources: 0,
    resident: 0,
  });
  expect(errors).toEqual([]);
});

test('Mapshaper binary tasks preserve 50000 point shapes and release borrowed runtime ownership', async ({
  page,
}) => {
  await page.goto('/mapseekai/emap/examples/luma-benchmark/?parameters=open');
  await page.waitForFunction(() => window.lumaBenchmark?.state === 'idle');
  await nativeWorker(page);
  const result = await page.evaluate(async () => {
    const { fixture, runtime, run } = startSpatialJobs(2);
    const data = fixture(50000, (i) => ({ value: i }));
    const next = fixture(50000, (i) => ({ value: i + 2 }));
    try {
      const batches = await Promise.all([run(data), run(next)]);
      const open = runtime.createScope('still-open');
      await open.dispose();
      return {
        counts: batches.map((batch) => batch.features.length),
        last: batches.map((batch) => batch.features.at(-1).properties.value),
        coordinate: batches[0].features.at(-1).geometry.coordinates[0],
        scopes: runtime.stats.scopes,
        leases: runtime.stats.leases,
        completed: runtime.stats.completed,
      };
    } finally {
      await runtime.dispose();
    }
  });
  expect(result.counts).toEqual([50000, 50000]);
  expect(result.last).toEqual([49999, 50001]);
  expect(result.coordinate).toEqual([4.9999, -4.9999]);
  expect(result).toMatchObject({ scopes: 0, leases: 0, completed: 2 });
  await expect.poll(() => page.workers().length).toBe(0);
});

test('public map operations retain CRS sanitization, worker events and map-owned disposal', async ({
  page,
}) => {
  await page.goto('/mapseekai/emap/examples/web-worker/?parameters=open');
  await expect(page.locator('#clean-btn')).toBeEnabled();
  await page.selectOption('#mode', 'on');
  await page.locator('#rebuild-btn').click();
  await expect(page.locator('#event-log')).toContainText('useWorker=true');
  await expect(page.locator('#clean-btn')).toBeEnabled();
  await page.locator('#clear-log-btn').click();
  await page.locator('#clean-btn').click();
  await expect(page.locator('#event-log')).toContainText('→ ok');
  await expect(page.locator('#event-log .ok')).toHaveCount(1);
  await expect(page.locator('#event-log .err')).toHaveCount(0);
  expect(page.workers().filter((worker) => worker.url().endsWith('/emap-worker.js'))).toHaveLength(
    1,
  );
  await page.selectOption('#mode', 'off');
  await page.locator('#rebuild-btn').click();
  await expect(page.locator('#event-log')).toContainText('useWorker=false');
  await expect
    .poll(() => page.workers().filter((worker) => worker.url().endsWith('/emap-worker.js')).length)
    .toBe(0);
});

test('real classic Mapshaper Worker preserves Date fields', async ({ page }) => {
  await page.goto('/mapseekai/emap/examples/luma-benchmark/?parameters=open');
  await page.waitForFunction(() => window.lumaBenchmark?.state === 'idle');
  await nativeWorker(page);
  const result = await page.evaluate(async () => {
    const when = new Date('2026-09-25T00:00:00Z');
    const { fixture, runtime, run } = startSpatialJobs();
    const data = fixture(1, () => ({ when, value: 2 }));
    const describe = (d) => ({
      date: d instanceof Date,
      value: d instanceof Date ? d.toISOString() : d,
    });
    try {
      const response = await run(data);
      const record = response.features[0].properties;
      return {
        before: describe(data.layers[0].data.getRecordAt(0).when),
        after: describe(record.when),
        operationResult: record.value,
      };
    } finally {
      await runtime.dispose();
    }
  });
  expect(result.before).toEqual({ date: true, value: '2026-09-25T00:00:00.000Z' });
  expect(result.operationResult).toBe(2);
  expect(result.after).toEqual(result.before);
});

test('large native arc buffers cross the real Worker without detaching the source', async ({
  page,
}) => {
  await page.goto('/mapseekai/emap/examples/luma-benchmark/?parameters=open');
  await page.waitForFunction(() => window.lumaBenchmark?.state === 'idle');
  await nativeWorker(page);
  const result = await page.evaluate(async () => {
    const { runtime, fixture, run } = startSpatialJobs();
    const data = fixture(1, () => ({ value: 2 }));
    const before = Float64Array.from({ length: 40000 }, (_, i) => i / 100000);
    const y = Float64Array.from(before, (_, i) => Math.sin(i / 200) / 100);
    data.arcs = nativeWorkerApi.createArcCollection(Uint32Array.of(before.length), before, y);
    data.layers[0].geometry_type = 'polyline';
    data.layers[0].shapes = {
      featureOffsets: Uint32Array.of(0, 1),
      partOffsets: Uint32Array.of(0, 1),
      arcIds: Int32Array.of(0),
    };
    try {
      const result = await run(data),
        feature = result.features[0];
      const path = feature.geometry.coordinates[0];
      return {
        sourceBytes: before.byteLength,
        count: path.length,
        last: path.at(-1)[0],
        value: feature.properties.value,
        leases: runtime.stats.leases,
      };
    } finally {
      await runtime.dispose();
    }
  });
  expect(result).toEqual({ sourceBytes: 320000, count: 40000, last: 0.39999, value: 2, leases: 0 });
});
