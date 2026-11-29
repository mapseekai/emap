import { afterEach, expect, it, vi } from 'vitest';
import { GeoTIFFReader } from '../../../src/integrations/geotiff/reader';
import { RasterWorkerClient } from '../../../src/integrations/geotiff/worker-client';
import {
  GEOTIFF_READER_BYTES,
  GEOTIFF_WORKER_PROTOCOL_VERSION,
} from '../../../src/integrations/geotiff/worker-protocol';
import { standaloneRuntime } from '../../../src/integrations/tasklane/runtime';
import { makeRasterFixture } from '../../utils/raster-fixture';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('collects full GeoTIFF worker diagnostics only around pixel reads', async () => {
  let receive: ((message: unknown) => void) | undefined;
  const worker = Object.assign(new EventTarget(), {
    postMessage(message: unknown) {
      queueMicrotask(() => receive?.(message));
    },
  });
  vi.stubGlobal('self', worker);
  await import('../../../src/integrations/geotiff/worker-entry');
  const snapshot = vi.spyOn(GeoTIFFReader.prototype, 'getTaskDiagnosticsSnapshot');
  const cacheBytes = 1024;
  const runtime = standaloneRuntime(
    'geotiff',
    () => ({
      postMessage(message) {
        queueMicrotask(() => worker.dispatchEvent(new MessageEvent('message', { data: message })));
      },
      onMessage(listener) {
        receive = listener;
        return () => {
          receive = undefined;
        };
      },
      onFailure: () => () => {},
      terminate() {},
    }),
    1,
    GEOTIFF_READER_BYTES + cacheBytes,
  );
  const cacheReport = () => runtime.diagnostics().pools[0].resources;
  try {
    const session = await runtime.createScope().acquireSession('geotiff', { mode: 'immediate' });
    const client = new RasterWorkerClient(session);
    const file = new File([makeRasterFixture({ compression: 'deflate' })], 'image.tif');
    await expect(client.call({ type: 'open', file, cacheBytes })).resolves.toMatchObject({
      type: 'metadata',
      protocolVersion: GEOTIFF_WORKER_PROTOCOL_VERSION,
    });
    const [openReport] = cacheReport();
    expect.soft(snapshot).not.toHaveBeenCalled();
    snapshot.mockClear();

    await expect(
      client.call({ type: 'read', request: { level: 0, window: [0, 0, 1, 1], samples: [0] } }),
    ).resolves.toMatchObject({
      type: 'result',
      result: {
        data: [new Uint8Array([180])],
        diagnostics: { blockCacheHits: 1, blockCacheLimitBytes: cacheBytes },
      },
    });
    expect.soft(snapshot).toHaveBeenCalledTimes(2);
    expect(cacheReport()).toMatchObject([
      {
        reservedBytes: GEOTIFF_READER_BYTES + cacheBytes,
        keys: ['0:0:0'],
        usedBytes: 192,
        hits: openReport.hits + 1,
        misses: 1,
        evictions: 0,
      },
    ]);
    snapshot.mockClear();

    await expect(
      runtime.trim({
        pool: 'geotiff',
        cacheBytesPerWorker: GEOTIFF_READER_BYTES,
        workersPerPool: 1,
      }),
    ).resolves.toMatchObject({ cacheBytesReleased: cacheBytes, workersReclaimed: 0, failures: [] });
    expect.soft(snapshot).not.toHaveBeenCalled();
    expect(cacheReport()).toMatchObject([
      { reservedBytes: GEOTIFF_READER_BYTES, keys: [], usedBytes: 0, evictions: 1 },
    ]);
  } finally {
    await runtime.dispose();
  }
});
