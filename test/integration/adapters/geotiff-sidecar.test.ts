import { rasterPlugin } from '@mapseekai/emap/presets/headless';
import { createWorkspace } from '@mapseekai/emap';
import { openGeoTIFF } from '@mapseekai/emap/geotiff';
import { expect, it, vi } from 'vitest';
import { RESOURCE_BYTES, standaloneRuntime } from '../../../src/integrations/tasklane/runtime';
import { makeRasterFixture } from '../../utils/raster-fixture';

it('reads a GDAL-style .ovr and keeps base pixels available after rejecting an incomplete restore', async () => {
  let receive: ((message: unknown) => void) | undefined;
  const worker = Object.assign(new EventTarget(), {
    postMessage(message: unknown) {
      queueMicrotask(() => receive?.(message));
    },
  });
  vi.stubGlobal('self', worker);
  const workerRuntime = standaloneRuntime(
    'geotiff',
    () => ({
      postMessage(data) {
        queueMicrotask(() => worker.dispatchEvent(new MessageEvent('message', { data })));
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
    RESOURCE_BYTES.geotiff,
  );
  const options = { workerRuntime, workerCount: 1, blockCacheBytes: 8 * 1024 ** 2 };
  try {
    await import('../../../src/integrations/geotiff/worker-entry');
    const base = new File([makeRasterFixture()], 'slope.tif');
    const overviewFile = new File(
      [
        makeRasterFixture({
          width: 4,
          height: 4,
          subfileType: 1,
          scaleFactor: 2,
          pixelValue: () => 67,
        }),
      ],
      'slope.tif.ovr',
    );
    const image = await openGeoTIFF(base, { overviewFile, ...options });
    const workspace = await createWorkspace({ plugins: [rasterPlugin] });
    try {
      await workspace.addSource('slope', { type: 'raster', data: image });
      expect(workspace.rasters.describe('slope').levels[1]).toMatchObject({
        source: 'external-overview',
        width: 4,
        height: 4,
      });
      const pixel = await workspace.rasters.readWindow('slope', {
        level: 1,
        window: [0, 0, 1, 1],
        samples: [0],
      });
      expect(pixel.data[0][0]).toBe(67);
      const expected = image.toReference();
      await expect(openGeoTIFF(base, { expected })).rejects.toMatchObject({
        code: 'OVERVIEW_FILE_CHANGED',
      });

      const native = await workspace.rasters.readWindow('slope', {
        level: 0,
        window: [0, 0, 1, 1],
        samples: [0],
      });
      expect(native.data[0][0]).toBe(180);
      await workspace.removeSource('slope');
      expect(workspace.hasSource('slope')).toBe(false);
    } finally {
      await workspace.dispose();
      image.dispose();
      await image.settled;
    }
  } finally {
    await workerRuntime.dispose();
    vi.unstubAllGlobals();
  }
});
