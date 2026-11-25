import { output } from '@mapseekai/tasklane/host';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type GeoTIFFAddOptions, geoTIFFPlugin } from '../../../src/integrations/geotiff/plugin';
import { GeoTIFFReader } from '../../../src/integrations/geotiff/reader';
import {
  GEOTIFF_WORKER_PROTOCOL_VERSION,
  type GeoTIFFWorkerCommand,
} from '../../../src/integrations/geotiff/worker-protocol';
import { settleContext } from '../../../src/runtime/context/settle';
import { rasterPlugin } from '../../../src/runtime/plugins/raster/plugin';
import { createTestMap } from '../../utils/plugin-test-map';
import { makeRasterFixture } from '../../utils/raster-fixture';
import { TasklaneTestWorker } from '../../utils/tasklane-worker';

describe('GeoTIFF file reference restoration', () => {
  beforeEach(() => {
    TasklaneTestWorker.instances = [];
    TasklaneTestWorker.cloneMessages = false;
    TasklaneTestWorker.handlers.raster = async (command: GeoTIFFWorkerCommand, context) => {
      if (command.type === 'configure') {
        return output({ type: 'configured', sessionId: context.sessionId });
      }
      if (command.type !== 'open') throw new Error('Expected a GeoTIFF metadata read');
      const reader = await GeoTIFFReader.open(command.file, {
        crs: command.crs,
        overviewFile: command.overviewFile,
      });
      try {
        return output({
          type: 'metadata',
          metadata: reader.metadata,
          protocolVersion: GEOTIFF_WORKER_PROTOCOL_VERSION,
        });
      } finally {
        reader.dispose();
      }
    };
    vi.stubGlobal('Worker', TasklaneTestWorker);
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
  });

  afterEach(() => {
    TasklaneTestWorker.cloneMessages = true;
    TasklaneTestWorker.handlers = {};
    vi.unstubAllGlobals();
  });

  it.each([
    'addFile',
    'addHandle',
  ] as const)('validates raster and overview references through %s', async (method) => {
    const map = await createTestMap();
    try {
      map.ctx.plugin(rasterPlugin());
      map.ctx.plugin(geoTIFFPlugin({ workerUrl: '/geotiff-worker.js', workerCount: 1 }));
      await settleContext(map.ctx);
      const add = (id: string, file: File, options?: GeoTIFFAddOptions) =>
        method === 'addFile'
          ? map.ctx.geoTIFF.addFile(id, file, options)
          : map.ctx.geoTIFF.addHandle(
              id,
              { getFile: async () => file } as FileSystemFileHandle,
              options,
            );
      const fileReference = (file: File) => ({
        filename: file.name,
        fileSize: file.size,
        lastModified: file.lastModified,
      });
      const file = new File([makeRasterFixture({ epsg: null })], 'image.tif', { lastModified: 15 });
      const overviewBytes = makeRasterFixture({
        epsg: null,
        width: 4,
        height: 4,
        scaleFactor: 2,
        subfileType: 1,
      });
      const overviewFile = new File([overviewBytes], 'image.tif.ovr', { lastModified: 16 });
      const changedOverview = new File([overviewBytes], overviewFile.name, { lastModified: 17 });
      const newFile = new File([makeRasterFixture({ epsg: 4326 })], 'new.tif');
      const expected = {
        kind: 'raster',
        storage: 'external-file',
        format: 'geotiff',
        ...fileReference(file),
        crs: 'EPSG:3857',
        overviewFile: fileReference(overviewFile),
      } as const;

      await expect.soft(add('changed', newFile, { expected })).rejects.toMatchObject({
        code: 'RASTER_FILE_CHANGED',
      });
      await expect
        .soft(add('missing-overview', file, { expected, crs: 'EPSG:3857' }))
        .rejects.toMatchObject({
          code: 'OVERVIEW_FILE_CHANGED',
        });
      await expect
        .soft(
          add('changed-overview', file, {
            expected,
            overviewFile: changedOverview,
            crs: 'EPSG:3857',
          }),
        )
        .rejects.toMatchObject({
          code: 'OVERVIEW_FILE_CHANGED',
        });
      expect.soft(TasklaneTestWorker.instances).toHaveLength(0);
      expect.soft(map.ctx.raster.getLayers()).toHaveLength(0);

      await expect.soft(add('restored', file, { expected, overviewFile })).resolves.toMatchObject({
        crs: 'EPSG:3857',
        overviewFile: expected.overviewFile,
      });
      await expect
        .soft(add('explicit-crs', file, { expected, overviewFile, crs: 'EPSG:4326' }))
        .resolves.toMatchObject({
          crs: 'EPSG:4326',
        });
      await expect(add('new', newFile)).resolves.toMatchObject({ crs: 'EPSG:4326' });
      expect(map.ctx.raster.getLayers().map((layer) => layer.id)).toEqual([
        'restored',
        'explicit-crs',
        'new',
      ]);
    } finally {
      await map.dispose();
    }
  });
});
