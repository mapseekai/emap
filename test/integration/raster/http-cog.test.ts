import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { expect, it, onTestFinished } from 'vitest';
import { openGeoTIFFUrl } from '../../../src/integrations/geotiff/raster-input';
import { GeoTIFFReader } from '../../../src/integrations/geotiff/reader';

it('reads GeoTIFF windows and overviews across real HTTP 206, refuses full fallback and reopens a cancelled session', async () => {
  // GDAL COG of example-geotiff.tif, native band 1, 128px tiles and original overviews.
  const fixture = new URL('../../fixtures/geotiff-range.tif.gz', import.meta.url);
  const bytes = gunzipSync(await readFile(fixture));
  const requests: { range: string | undefined; validator: string | undefined }[] = [];
  const waiting = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const server = createServer((request, response) => {
    const range = request.headers.range;
    const validator = request.headersDistinct['if-range']?.[0];
    requests.push({ range, validator });
    if (request.url === '/whole.tif') {
      response.writeHead(200).end(bytes);
      return;
    }
    const match = range?.match(/^bytes=(\d+)-(\d+)$/);
    if (!match) {
      response.writeHead(416).end();
      return;
    }
    const first = Number(match[1]),
      last = Number(match[2]);
    if (first < 0 || first > last || last >= bytes.length) {
      response.writeHead(416).end();
      return;
    }
    response.writeHead(206, {
      'Content-Type': 'image/tiff',
      'Content-Range': 'bytes ' + first + '-' + last + '/' + bytes.length,
      ETag: request.url === '/changed.tif' && validator ? '"new"' : '"current"',
    });
    if (request.url === '/delayed.tif' && validator) {
      response.once('close', () => finished.resolve());
      response.write(bytes.subarray(first, first + 1));
      waiting.resolve();
      return;
    }
    response.end(bytes.subarray(first, last + 1));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server port');
  const origin = 'http://127.0.0.1:' + address.port;
  try {
    await expect(openGeoTIFFUrl(origin + '/whole.tif')).rejects.toMatchObject({
      code: 'RANGE_REQUIRED',
    });
    await expect(openGeoTIFFUrl(origin + '/changed.tif')).rejects.toThrow(/RASTER_FILE_CHANGED/);
    const controller = new AbortController();
    const abandoned = openGeoTIFFUrl(origin + '/delayed.tif', { signal: controller.signal });
    await waiting.promise;
    controller.abort();
    await expect(abandoned).rejects.toThrow();
    await finished.promise;
    requests.length = 0;
    const local = await GeoTIFFReader.open(new File([Uint8Array.from(bytes)], 'reference.tif'));
    onTestFinished(() => local.dispose());
    const remote = await openGeoTIFFUrl(origin + '/grid.tif');
    onTestFinished(() => remote.dispose());

    expect(remote.metadata.levels.map(({ width }) => width)).toEqual([256, 128, 64, 32]);
    expect(remote.metadata.levels[0].tileWidth).toBe(128);
    for (const level of [0, 1, 2, 3]) {
      const query = { level, window: [1, 2, 3, 4] as const, samples: [0] };
      const original = await local.readWindow(query);
      expect((await remote.readWindow(query)).data).toEqual(original.data);
    }
    expect(requests[0]).toEqual({ range: 'bytes=0-7', validator: undefined });
    expect(requests.length).toBeGreaterThan(1);
    expect(requests.slice(1).every(({ validator }) => validator === '"current"')).toBe(true);
    expect(requests.every(({ range }) => range && range !== 'bytes=0-' + (bytes.length - 1))).toBe(
      true,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
