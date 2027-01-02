import { RasterError } from '../../domain/raster/policy';
import { createAbortScope } from '../../shared/abort-scope';

async function readRange(
  url: URL,
  start: number,
  end: number,
  signal?: AbortSignal,
  expectedSize?: number,
  etag?: string,
) {
  signal?.throwIfAborted();
  const headers = new Headers({ Range: 'bytes=' + start + '-' + end });
  if (etag) headers.set('If-Range', etag);
  const response = await fetch(url, { signal, headers });
  const range = response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/i);
  const size = Number(range?.[3]);
  if (
    response.status !== 206 ||
    !range ||
    Number(range[1]) !== start ||
    Number(range[2]) !== end ||
    !Number.isSafeInteger(size) ||
    size <= end ||
    (expectedSize !== undefined && size !== expectedSize)
  ) {
    await response.body?.cancel();
    throw new RasterError(
      'RANGE_REQUIRED',
      'Expected an exact HTTP 206 range. Full-file downloads require explicit import.',
    );
  }
  const length = end - start + 1;
  if (!response.body) throw new RasterError('TRUNCATED_TIFF_RANGE', 'Missing response body');
  const reader = response.body.getReader();
  const output = new Uint8Array(length);
  let offset = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > length) {
        await reader.cancel();
        throw new RasterError('INVALID_TIFF_RANGE', 'Response exceeded requested length');
      }
      output.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== length) throw new RasterError('TRUNCATED_TIFF_RANGE', 'Incomplete range response');
  return { data: output.buffer, size, etag: response.headers.get('etag') ?? undefined };
}

export class RangeFile extends File {
  private readonly lifetime = new AbortController();
  private constructor(
    private readonly url: URL,
    private readonly byteLength: number,
    private readonly tag?: string,
  ) {
    super([], decodeURIComponent(url.pathname.split('/').pop() || 'image.tif'), {
      lastModified: 0,
      type: 'image/tiff',
    });
  }
  override get size(): number {
    return this.byteLength;
  }
  static async open(input: string | URL, signal?: AbortSignal) {
    const url = new URL(input, globalThis.location?.href);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
      throw new RasterError('INVALID_RASTER_URL', 'Expected an HTTP(S) raster location');
    const { size, etag } = await readRange(url, 0, 7, signal);
    return new RangeFile(url, size, etag?.startsWith('W/') ? undefined : etag);
  }
  async read(offset: number, length: number, signal?: AbortSignal): Promise<ArrayBuffer> {
    if (!length) return new ArrayBuffer(0);
    const scope = createAbortScope([this.lifetime.signal, signal]);
    try {
      const chunk = await readRange(
        this.url,
        offset,
        offset + length - 1,
        scope.signal,
        this.byteLength,
        this.tag,
      );
      if (this.tag && chunk.etag && this.tag !== chunk.etag)
        throw new RasterError('RASTER_FILE_CHANGED', 'The remote object changed during a read');
      return chunk.data;
    } finally {
      scope.dispose();
    }
  }
  close(): void {
    this.lifetime.abort();
  }
}
