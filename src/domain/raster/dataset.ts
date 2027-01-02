import type { RasterDataset } from '../data/dataset';
import { parseCRS } from '../geo/crs/crs';
import { createAbortScope } from '../../shared/abort-scope';
import { awaitWithSignal } from '../../shared/await-with-signal';
import { RasterError, validateRasterRead } from './policy';
import type { RasterMetadata, RasterReadRequest, RasterReadResult, RasterSource } from './types';

export function describeRaster(
  sourceId: string,
  id: string,
  metadata: RasterMetadata,
): RasterDataset {
  const { levels, filename, bounds, origin, resolution, noData, alphaBand, palette, statistics } =
    metadata;
  const base = levels[0];
  if (
    !sourceId ||
    !id ||
    !base ||
    base.id !== 0 ||
    !levels.every(
      (level) =>
        [level.samples, level.width, level.height, level.tileWidth, level.tileHeight].every(
          (n) => Number.isSafeInteger(n) && n > 0,
        ) &&
        level.samples === level.bits.length &&
        level.samples === level.formats.length,
    ) ||
    new Set(levels.map((l) => l.id)).size !== levels.length ||
    ![...bounds, ...origin, ...resolution].every(Number.isFinite) ||
    bounds[2] <= bounds[0] ||
    bounds[3] <= bounds[1] ||
    resolution[0] === 0 ||
    resolution[1] === 0 ||
    (alphaBand !== null &&
      (!Number.isInteger(alphaBand) || alphaBand < 0 || alphaBand >= base.samples))
  )
    throw new RasterError('INVALID_RASTER', 'Invalid raster grid or bands');
  const crs = metadata.crs
    ? parseCRS(metadata.crs)
    : ({ type: 'unknown', coordinateSystem: null } as const);
  const bands = base.bits.map((bits, index) => {
    const stats = statistics?.[index];
    return Object.freeze({
      index,
      bits,
      sampleFormat: base.formats[index],
      noData: index === alphaBand ? null : noData,
      ...(stats ? { statistics: Object.freeze({ ...stats }) } : {}),
    });
  });
  return Object.freeze({
    kind: 'raster',
    id,
    name: filename,
    sourceId,
    readOnly: true,
    info: Object.freeze({ crs: Object.freeze(crs) }),
    width: base.width,
    height: base.height,
    bounds: Object.freeze([...bounds] as const),
    origin: Object.freeze([...origin] as const),
    resolution: Object.freeze([...resolution] as const),
    levels: Object.freeze(
      levels.map((level) =>
        Object.freeze({
          ...level,
          bits: Object.freeze([...level.bits]),
          formats: Object.freeze([...level.formats]),
        }),
      ),
    ),
    bands: Object.freeze(bands),
    alphaBand,
    ...(palette ? { palette: Object.freeze([...palette]) } : {}),
  });
}

function copySamples(result: RasterReadResult): RasterReadResult {
  return {
    width: result.width,
    height: result.height,
    // A provider can return a Uint8Array subclass whose own slice() aliases its storage.
    data: result.data.map((samples) => Uint8Array.prototype.slice.call(samples)),
  };
}

/** One pool per snapshot. Lease release is idempotent and cannot dispose another window's reader. */
export class RasterLeasePool {
  private readonly cache = new Map<string, RasterReadResult>();
  private readonly lifetime = new AbortController();
  private bytes = 0;
  private leases = 0;
  private closing = false;
  private drained?: () => void;
  private completion?: Promise<void>;
  private reads = 0;
  private hits = 0;
  constructor(
    readonly source: RasterSource,
    private readonly owned = true,
    private readonly cacheBytes = 32 * 1024 ** 2,
  ) {
    if (!Number.isSafeInteger(cacheBytes) || cacheBytes < 0)
      throw new RangeError('Invalid raster cache budget');
  }
  get signal(): AbortSignal {
    return this.lifetime.signal;
  }
  acquire() {
    if (this.closing) throw new RasterError('SOURCE_CLOSED', 'Raster snapshot is closed');
    this.leases++;
    let held = true;
    return {
      source: this.source,
      signal: this.lifetime.signal,
      wait: <T>(pending: Promise<T>, signal: AbortSignal) =>
        this.owned ? pending : awaitWithSignal(pending, signal),
      release: () => {
        if (!held) return;
        held = false;
        this.leases--;
        if (!this.leases) this.drained?.();
      },
    };
  }
  async readWindow(request: RasterReadRequest, signal?: AbortSignal): Promise<RasterReadResult> {
    signal?.throwIfAborted();
    if (request.window.length !== 4)
      throw new RasterError('INVALID_WINDOW', 'Expected four half-open pixel offsets');
    const stable: RasterReadRequest = {
      level: request.level,
      window: [...request.window],
      samples: [...request.samples],
    };
    const level = validateRasterRead(this.source.metadata.levels, stable);
    const lease = this.acquire();
    const scope = createAbortScope([signal, this.lifetime.signal]);
    try {
      const key = [level.id, ...stable.window, ...stable.samples].join('/');
      const cached = this.cache.get(key);
      if (cached) {
        this.hits++;
        this.cache.delete(key);
        this.cache.set(key, cached);
        return copySamples(cached);
      }
      this.reads++;
      const result = await lease.wait(lease.source.readWindow(stable, scope.signal), scope.signal);
      scope.signal.throwIfAborted();
      const width = stable.window[2] - stable.window[0],
        height = stable.window[3] - stable.window[1];
      if (
        result.width !== width ||
        result.height !== height ||
        result.data.length !== stable.samples.length ||
        result.data.some((b) => b.length !== width * height)
      )
        throw new RasterError(
          'INVALID_RASTER_READ',
          'Provider returned an incomplete raster window',
        );
      const bytes = result.data.reduce((sum, band) => sum + band.byteLength, 0);
      if (bytes <= this.cacheBytes && !this.cache.has(key)) {
        this.cache.set(key, copySamples(result));
        this.bytes += bytes;
        while (this.bytes > this.cacheBytes) {
          const first = this.cache.entries().next().value;
          if (!first) break;
          const [oldKey, entry] = first;
          this.cache.delete(oldKey);
          this.bytes -= entry.data.reduce((sum, band) => sum + band.byteLength, 0);
        }
      }
      return copySamples(result);
    } finally {
      scope.dispose();
      lease.release();
    }
  }
  stats() {
    return {
      leases: this.leases,
      bytes: this.bytes,
      reads: this.reads,
      hits: this.hits,
      closed: this.closing,
    };
  }
  async close(): Promise<void> {
    if (this.completion) return this.completion;
    this.closing = true;
    this.lifetime.abort();
    this.cache.clear();
    this.bytes = 0;
    const drained = this.leases
      ? new Promise<void>((resolve) => {
          this.drained = resolve;
        })
      : Promise.resolve();
    this.completion = drained.then(async () => {
      if (this.owned) {
        this.source.dispose();
        await this.source.settled;
      }
    });
    return this.completion;
  }
}
