import { output } from '@mapseekai/tasklane/host';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  openGeoTIFF,
  openGeoTIFFHandle,
  type OpenGeoTIFFOptions,
} from '../../../src/integrations/geotiff/source';
import type { RasterSource } from '../../../src/domain/raster/types';
import { GeoTIFFReader } from '../../../src/integrations/geotiff/reader';
import {
  GEOTIFF_WORKER_PROTOCOL_VERSION,
  type GeoTIFFWorkerCommand,
} from '../../../src/integrations/geotiff/worker-protocol';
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

  it.each(['openGeoTIFF', 'openGeoTIFFHandle'] as const)(
    'validates raster and overview identities before decoding via %s',
    async (method) => {
      const readers: RasterSource[] = [];
      try {
        const add = async (file: File, options: OpenGeoTIFFOptions = {}) => {
          const settings = { workerUrl: '/geotiff-worker.js', workerCount: 1, ...options };
          const source =
            method === 'openGeoTIFF'
              ? await openGeoTIFF(file, settings)
              : await openGeoTIFFHandle(
                  { getFile: async () => file } as FileSystemFileHandle,
                  settings,
                );
          readers.push(source);
          return source.toReference();
        };
        const fileReference = (file: File) => ({
          filename: file.name,
          fileSize: file.size,
          lastModified: file.lastModified,
        });
        const file = new File([makeRasterFixture({ epsg: null })], 'image.tif', {
          lastModified: 15,
        });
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

        await expect.soft(add(newFile, { expected })).rejects.toMatchObject({
          code: 'RASTER_FILE_CHANGED',
        });
        await expect.soft(add(file, { expected, crs: 'EPSG:3857' })).rejects.toMatchObject({
          code: 'OVERVIEW_FILE_CHANGED',
        });
        await expect
          .soft(
            add(file, {
              expected,
              overviewFile: changedOverview,
              crs: 'EPSG:3857',
            }),
          )
          .rejects.toMatchObject({
            code: 'OVERVIEW_FILE_CHANGED',
          });
        expect.soft(TasklaneTestWorker.instances).toHaveLength(0);
        expect(readers).toHaveLength(0);

        await expect.soft(add(file, { expected, overviewFile })).resolves.toMatchObject({
          crs: 'EPSG:3857',
          overviewFile: expected.overviewFile,
        });
        await expect
          .soft(add(file, { expected, overviewFile, crs: 'EPSG:4326' }))
          .resolves.toMatchObject({
            crs: 'EPSG:4326',
          });
        await expect(add(newFile)).resolves.toMatchObject({ crs: 'EPSG:4326' });

        expect(readers).toHaveLength(3);
        for (const reader of readers) {
          expect(Object.values(reader.toReference())).not.toContain(file);
          expect(JSON.parse(JSON.stringify(reader.toReference()))).toEqual(reader.toReference());
        }
      } finally {
        for (const source of readers) source.dispose();
        await Promise.all(readers.map((reader) => reader.settled));
        expect(
          TasklaneTestWorker.instances.every((worker) => worker.terminate.mock.calls.length === 1),
        ).toBe(true);
      }
    },
  );
});
