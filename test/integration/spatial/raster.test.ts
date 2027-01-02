import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeRaster, RasterLeasePool } from '../../../src/domain/raster/dataset';
import { validateLayer } from '../../../src/domain/style/specification';
import { readNativePixel, drawRasterFrame } from '../../../src/engine/rendering/raster/frame';
import { openGeoTIFFUrl, openRasterInput } from '../../../src/integrations/geotiff/raster-input';
import { RangeFile } from '../../../src/integrations/geotiff/range-file';
import { LocalRasterFileSource } from '../../../src/integrations/geotiff/file-source';
import { GeoTIFFReader } from '../../../src/integrations/geotiff/reader';
import {
  prepareDisplayFile,
  displaySettings,
} from '../../../src/integrations/geotiff/display-file';
import { makeRasterFixture } from '../../utils/raster-fixture';

function image() {
  return makeRasterFixture({
    width: 16,
    height: 16,
    bands: 1,
    bits: 8,
    pixelValue: (x, y) => x + y * 16,
  }).slice();
}

afterEach(() => {
  vi.unstubAllGlobals();
});
describe('read-only raster workspace', () => {
  it('isolates typed-array views with aliasing slice and releases aborted borrowed reads', async () => {
    const reader = await GeoTIFFReader.open(new File([image()], 'view.tif'));
    const buffer = Buffer.from([42]);
    const source = {
      metadata: reader.metadata,
      toReference: () => reader.toReference(),
      dispose: vi.fn(),
      readWindow: vi
        .fn()
        .mockResolvedValueOnce({ width: 1, height: 1, data: [buffer] })
        .mockImplementation(() => new Promise(() => {})),
    };
    const pool = new RasterLeasePool(source, false);
    try {
      const query = { level: 0, window: [0, 0, 1, 1] as const, samples: [0] };
      const first = await pool.readWindow(query);
      first.data[0][0] = 16;
      const second = await pool.readWindow(query);
      expect(second.data[0][0]).toBe(42);
      expect(buffer[0]).toBe(42);
      const delayed = pool.readWindow({ ...query, window: [1, 0, 2, 1] });
      const closing = pool.close();
      await expect(delayed).rejects.toMatchObject({ name: 'AbortError' });
      await closing;
      expect(pool.stats().leases).toBe(0);
      expect(source.dispose).not.toHaveBeenCalled();
    } finally {
      await pool.close();
      reader.dispose();
    }
  });
  it('accepts structural files and checks the combined import budget before reading', async () => {
    const bytes = Uint8Array.of(1, 2, 3);
    const file = {
      name: 'river.tif',
      lastModified: 15,
      type: 'image/tiff',
      size: 3,
      arrayBuffer: vi.fn(async () => bytes.buffer),
    };
    const prepared = await prepareDisplayFile(file, {
      overviewFile: { size: 3, arrayBuffer: file.arrayBuffer },
      workerCount: 2,
    });
    expect(prepared).toMatchObject({
      name: file.name,
      size: 3,
      lastModified: 15,
      type: 'image/tiff',
    });
    expect(displaySettings(prepared)).toMatchObject({
      workerCount: 2,
      overviewFile: { name: 'river.tif.ovr', size: 3 },
    });
    expect(file.arrayBuffer).toHaveBeenCalledTimes(2);
    await expect(
      prepareDisplayFile({ ...file, size: Number.MAX_SAFE_INTEGER }, {}),
    ).rejects.toThrow('RASTER_FILE_TOO_LARGE');
    expect(file.arrayBuffer).toHaveBeenCalledTimes(2);
    await expect(prepareDisplayFile({ ...file, size: 2 }, {})).rejects.toThrow('INVALID_RASTER');
    const controller = new AbortController();
    controller.abort();
    await expect(prepareDisplayFile(file, { signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(file.arrayBuffer).toHaveBeenCalledTimes(3);
  });
  it('keeps large native files seekable and bounds materialized inputs before reading either file', async () => {
    const file = new File([image()], 'native.tif');
    const fullRead = vi.spyOn(file, 'arrayBuffer');
    const budget = 2 * 1024 ** 3;
    Object.defineProperty(file, 'size', { value: budget + 1 });
    await expect(prepareDisplayFile(file, {})).rejects.toMatchObject({
      code: 'RASTER_FILE_TOO_LARGE',
    });
    const prepared = await prepareDisplayFile(file, {}, budget + 1);
    expect(prepared.name).toBe(file.name);
    expect(fullRead).not.toHaveBeenCalled();
    const read = vi.fn(async () => new ArrayBuffer(1));
    await expect(
      prepareDisplayFile(
        { size: budget, arrayBuffer: read },
        { overviewFile: { size: 1, arrayBuffer: read } },
        budget + 1,
      ),
    ).rejects.toMatchObject({ code: 'RASTER_FILE_TOO_LARGE' });
    expect(read).not.toHaveBeenCalled();
  });

  it('uses native off-thread display rendering, validates every result and drains cancelled tile leases', async () => {
    const reader = await GeoTIFFReader.open(new File([image()], 'worker.tif'));
    const source = Object.assign(reader, {
      renderTile: vi.fn(
        async ({ width, height }: { width: number; height: number }, signal?: AbortSignal) => {
          if (signal?.aborted) throw signal.reason;
          return { width, height, rgba: new Uint8ClampedArray(width * height * 4).fill(67) };
        },
      ),
    });
    const pool = new RasterLeasePool(source);
    const write = vi.fn();
    const ctx = Object.assign(Object.create(null), { putImageData: write });
    vi.stubGlobal(
      'ImageData',
      class {
        constructor(
          readonly data: Uint8ClampedArray,
          readonly width: number,
          readonly height: number,
        ) {}
      },
    );
    try {
      const view = { box: reader.metadata.bounds, width: 256, height: 256 };
      const controller = new AbortController();
      await expect(drawRasterFrame(ctx, pool, view, {}, controller.signal)).resolves.toBe(1);
      expect(source.renderTile).toHaveBeenCalledOnce();
      expect(write.mock.calls[0][0].data[0]).toBe(67);
      expect(pool.stats()).toMatchObject({ reads: 0, leases: 0 });
      source.renderTile.mockResolvedValueOnce({
        width: 1,
        height: 1,
        rgba: new Uint8ClampedArray(1),
      });
      await expect(drawRasterFrame(ctx, pool, view, {}, controller.signal)).rejects.toThrow(
        'Incomplete',
      );
      expect(write).toHaveBeenCalledOnce();
      const stale = drawRasterFrame(ctx, pool, view, {}, controller.signal);
      controller.abort();
      await expect(stale).rejects.toMatchObject({ name: 'AbortError' });
      expect(pool.stats().leases).toBe(0);
      expect(write).toHaveBeenCalledOnce();
    } finally {
      await pool.close();
    }
  });
  it.each([null, 0, Number.NaN])(
    'isolates raw windows and preserves noData %s through metadata copies',
    async (noData) => {
      const source = await GeoTIFFReader.open(new File([image()], 'test.tif'));
      const pool = new RasterLeasePool(source);
      try {
        const metadata = { ...source.metadata, noData };
        const image = describeRaster('source', 'id', metadata);
        expect(image.bands[0].noData).toBe(noData);
        expect(image.readOnly).toBe(true);
        expect(Object.isFrozen(image.levels[0].bits)).toBe(true);
        const request = { level: 0, window: [0, 0, 2, 2] as const, samples: [0] };
        const first = await pool.readWindow(request);
        expect(Array.from(first.data[0])).toEqual([0, 1, 16, 17]);
        first.data[0][0] = 88;
        expect((await pool.readWindow(request)).data[0][0]).toBe(0);
        const { origin, resolution } = metadata;
        expect(
          await readNativePixel(
            pool,
            origin[0] + resolution[0] * 1.5,
            origin[1] + resolution[1] * 0.5,
          ),
        ).toEqual({ col: 1, row: 0, samples: [1] });
        await expect(pool.readWindow({ ...request, window: [0, 0, 17, 1] })).rejects.toMatchObject({
          code: 'INVALID_WINDOW',
        });
        await expect(pool.readWindow({ ...request, samples: [1] })).rejects.toMatchObject({
          code: 'INVALID_BANDS',
        });
        const abort = new AbortController();
        abort.abort();
        await expect(pool.readWindow(request, abort.signal)).rejects.toMatchObject({
          name: 'AbortError',
        });
        expect(pool.stats()).toMatchObject({ reads: 2, hits: 1, leases: 0 });
      } finally {
        await pool.close();
      }
      expect(pool.stats()).toMatchObject({ bytes: 0, leases: 0, closed: true });
    },
  );
  it('retains a shared reader until the last lease, preserving borrowed ownership', async () => {
    const source = await GeoTIFFReader.open(new File([image()], 'test.tif'));
    const disposed = vi.spyOn(source, 'dispose');
    const borrowed = await openRasterInput(source);
    await borrowed.close();
    expect(disposed).not.toHaveBeenCalled();
    const owner = new RasterLeasePool(source);
    const a = owner.acquire(),
      b = owner.acquire();
    const closing = owner.close();
    a.release();
    a.release();
    expect(() => owner.acquire()).toThrow();
    expect(disposed).not.toHaveBeenCalled();
    b.release();
    await Promise.all([closing, owner.close()]);
    expect(disposed).toHaveBeenCalledTimes(1);
  });
  it('refuses full object fallback before consuming a TIFF body', async () => {
    const response = new Response(image(), { status: 200 });
    const read = vi.spyOn(response, 'arrayBuffer');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response),
    );
    await expect(openGeoTIFFUrl('https://example.invalid/test.tif')).rejects.toMatchObject({
      code: 'RANGE_REQUIRED',
    });
    expect(read).not.toHaveBeenCalled();
  });
  it('reopens a COG using exact bounded 206 responses', async () => {
    const data = image();
    const reads: number[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: URL, options: RequestInit) => {
        const range = new Headers(options.headers).get('range')?.match(/^bytes=(\d+)-(\d+)$/);
        if (!range) throw new Error('Missing Range');
        const first = Number(range[1]),
          last = Number(range[2]);
        reads.push(last - first + 1);
        return new Response(data.slice(first, last + 1), {
          status: 206,
          headers: {
            'Content-Range': 'bytes ' + first + '-' + last + '/' + data.length,
            ETag: '"test"',
          },
        });
      }),
    );
    const source = await openGeoTIFFUrl('https://example.invalid/test.tif');
    try {
      const result = await source.readWindow({ level: 0, window: [1, 2, 3, 3], samples: [0] });
      expect(Array.from(result.data[0])).toEqual([33, 34]);
      expect(reads[0]).toBe(8);
      expect(reads.every((bytes) => bytes > 0 && bytes <= data.byteLength)).toBe(true);
    } finally {
      source.dispose();
    }
  });
  it.each(['abort', 'close'] as const)(
    'discards late COG ranges after %s and reopens without carrying a stale page',
    async (action) => {
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      let generation = 1;
      const transport = vi.fn(async (_url: URL, options: RequestInit) => {
        const headers = new Headers(options.headers);
        const range = headers.get('range');
        const header = range === 'bytes=0-7';
        const revision = generation;
        if (!header) {
          expect(range).toBe('bytes=8-9');
          expect(headers.get('if-range')).toBe('"grid-' + revision + '"');
          if (revision === 1) {
            entered.resolve();
            await resume.promise;
          }
        }
        return new Response(new Uint8Array(header ? 8 : 2).fill(revision), {
          status: 206,
          headers: {
            'Content-Range': header ? 'bytes 0-7/10' : 'bytes 8-9/10',
            ETag: '"grid-' + revision + '"',
          },
        });
      });
      vi.stubGlobal('fetch', transport);
      const open = async () =>
        new LocalRasterFileSource(await RangeFile.open('https://example.invalid/tiny.tif'));
      const source = await open();
      const tile = [{ offset: 8, length: 2 }];
      const controller = new AbortController();
      const stale = source.fetchPackedRanges(tile, controller.signal);
      await entered.promise;
      if (action === 'close') await source.close();
      else controller.abort();
      generation++;
      const next = await open();
      try {
        const pixels = await next.fetchPackedRanges(tile);
        expect(new Uint8Array(pixels)).toEqual(Uint8Array.of(2, 2));
        resume.resolve();
        if (action === 'close')
          await expect(stale).rejects.toMatchObject({ code: 'SOURCE_CLOSED' });
        else await expect(stale).rejects.toMatchObject({ name: 'AbortError' });
        expect(new Uint8Array(pixels)).toEqual(Uint8Array.of(2, 2));
        expect(transport).toHaveBeenCalledTimes(4);
      } finally {
        resume.resolve();
        await source.close();
        await next.close();
      }
    },
  );

  it('rejects vector-only fields in a raster style', () => {
    const base = { source: 'photo', type: 'raster' as const, id: 'image' };
    expect(() => validateLayer({ ...base, paint: { bands: [0], stretch: 'none' } })).not.toThrow();
    const filter = ['get', 'active'];
    const invalid = { ...base, filter };
    expect(() => validateLayer(invalid)).toThrow();
    expect(() => validateLayer({ ...base, paint: { opacity: 2 } })).toThrow();
  });
});
