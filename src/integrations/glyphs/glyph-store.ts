import type { Glyph, GlyphProvider } from '../../domain/style/glyph';
import { type DecodedGlyphRange, glyphRangeStart } from './glyph-pbf';
import { type GlyphSource, requestGlyphRange, validateGlyphTemplate } from './glyph-range';

export type { GlyphSource } from './glyph-range';
export { validateGlyphTemplate } from './glyph-range';

const MAX_REQUESTS = 4;
const MAX_PENDING_RANGES = 256;
const MAX_CACHED_RANGES = 256;
const MAX_CACHE_BYTES = 16 * 1024 ** 2;

interface UnavailableRange {
  readonly retryAt: number;
}

type CachedRange = DecodedGlyphRange | UnavailableRange;

interface PendingRange {
  readonly key: string;
  readonly start: number;
  readonly fontStack: readonly string[];
  readonly source: GlyphSource;
  readonly controller: AbortController;
  readonly waiters: Set<(error?: Error) => void>;
  running: boolean;
}

function abortError(): DOMException {
  return new DOMException('Glyph request cancelled', 'AbortError');
}

function rangeKey(fontStack: readonly string[], start: number): string {
  return JSON.stringify([start, fontStack]);
}

/** A map-owned range cache shared by its native text consumers. */
export class GlyphStore implements GlyphProvider {
  private source: GlyphSource | undefined;
  private disposed = false;
  private reportedMissingSource = false;
  private revision = 0;
  private cachedBytes = 0;
  private activeRequests = 0;
  private readonly cache = new Map<string, CachedRange>();
  private readonly requests = new Map<string, PendingRange>();
  private readonly capacityWaiters = new Set<(error?: Error) => void>();

  constructor(
    source: GlyphSource | undefined,
    private readonly report: (error: Error) => void,
  ) {
    if (source) {
      validateGlyphTemplate(source.url);
      this.source = { ...source };
    }
  }

  /** Identifies the current source for renderers that retain glyphs. */
  get generation(): number {
    return this.revision;
  }

  /** Sum of the retained single-channel glyph bitmap sizes. */
  get bytes(): number {
    return this.cachedBytes;
  }

  /** Switches source only when its URL or request transform changes. */
  setSource(source: GlyphSource | undefined): void {
    if (
      this.disposed ||
      (source?.url === this.source?.url &&
        source?.transformRequest === this.source?.transformRequest)
    ) {
      return;
    }
    if (source) validateGlyphTemplate(source.url);
    this.source = source ? { ...source } : undefined;
    this.invalidate();
  }

  /** Returns undefined for unrequested data and null for a missing or unavailable glyph. */
  get(fontStack: readonly string[], codePoint: number): Glyph | null | undefined {
    const start = glyphRangeStart(codePoint);
    if (start === undefined || fontStack.length === 0 || this.disposed) return null;
    if (!this.source) return this.reportedMissingSource ? null : undefined;

    const key = rangeKey(fontStack, start);
    const cached = this.getCached(key);
    if (!cached) return undefined;
    return 'glyphs' in cached ? (cached.glyphs.get(codePoint) ?? null) : null;
  }

  /** Reports the expiry of a cached range failure eligible for retry. */
  getRangeRetryAt(fontStack: readonly string[], codePoint: number): number | undefined {
    const start = glyphRangeStart(codePoint);
    if (start === undefined) return undefined;
    const range = this.cache.get(rangeKey(fontStack, start));
    if (range && 'retryAt' in range && Number.isFinite(range.retryAt)) return range.retryAt;
    return undefined;
  }

  /** Requests a range, or returns undefined when the queue cannot admit it yet. */
  load(
    fontStack: readonly string[],
    codePoint: number,
    signal: AbortSignal,
  ): Promise<void> | undefined {
    if (signal.aborted || this.disposed) return Promise.reject(abortError());
    const start = glyphRangeStart(codePoint);
    if (start === undefined || fontStack.length === 0) return Promise.resolve();

    const source = this.source;
    if (!source) {
      if (!this.reportedMissingSource) {
        this.reportedMissingSource = true;
        this.report(new Error('Configure a glyphs URL to draw native map text'));
      }
      return Promise.resolve();
    }

    const key = rangeKey(fontStack, start);
    if (this.getCached(key)) return Promise.resolve();

    let pending = this.requests.get(key);
    if (!pending) {
      if (this.requests.size >= MAX_PENDING_RANGES) return undefined;
      pending = {
        key,
        start,
        source,
        fontStack: [...fontStack],
        controller: new AbortController(),
        waiters: new Set(),
        running: false,
      };
      this.requests.set(key, pending);
    }
    const request = pending;
    const ready = new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        signal.removeEventListener('abort', onAbort);
        request.waiters.delete(finish);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => {
        const error = abortError();
        finish(error);
        if (request.waiters.size === 0) {
          this.releaseRequest(key);
          request.controller.abort(error);
        }
      };
      request.waiters.add(finish);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    this.drain();
    return ready;
  }

  /** Waits for a queue slot without registering another range request. */
  waitForCapacity(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.disposed) return Promise.reject(abortError());
    if (this.requests.size < MAX_PENDING_RANGES) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const finish = (error?: Error) => {
        signal.removeEventListener('abort', onAbort);
        this.capacityWaiters.delete(finish);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => finish(abortError());
      this.capacityWaiters.add(finish);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Cancels all requests and releases all cached ranges. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.source = undefined;
    this.invalidate();
  }

  private getCached(key: string): CachedRange | undefined {
    const cached = this.cache.get(key);
    if (!cached) return undefined;
    this.cache.delete(key);
    if ('retryAt' in cached && cached.retryAt <= Date.now()) return undefined;
    this.cache.set(key, cached);
    return cached;
  }

  private cacheRange(key: string, range: CachedRange): void {
    this.cache.set(key, range);
    if ('bytes' in range) this.cachedBytes += range.bytes;
    for (const [oldKey, oldRange] of this.cache) {
      if (this.cache.size <= MAX_CACHED_RANGES && this.cachedBytes <= MAX_CACHE_BYTES) break;
      this.cache.delete(oldKey);
      if ('bytes' in oldRange) this.cachedBytes -= oldRange.bytes;
    }
  }

  private drain(): void {
    for (const request of this.requests.values()) {
      if (this.activeRequests >= MAX_REQUESTS) break;
      if (request.running) continue;
      request.running = true;
      this.activeRequests++;
      void this.run(request);
    }
  }

  private releaseRequest(key: string): void {
    this.requests.delete(key);
    for (const finish of this.capacityWaiters) finish();
  }

  private async run(request: PendingRange): Promise<void> {
    const { signal } = request.controller;
    try {
      const range = await requestGlyphRange(
        request.source,
        request.fontStack,
        request.start,
        signal,
      );
      if (signal.aborted) return;

      this.releaseRequest(request.key);
      if ('error' in range) {
        this.cacheRange(request.key, { retryAt: Date.now() + range.retryAfterMs });
      } else {
        this.cacheRange(request.key, range);
      }
      for (const finish of request.waiters) finish();
      if ('error' in range) this.report(range.error);
    } catch (error) {
      if (this.requests.get(request.key) !== request) return;

      this.releaseRequest(request.key);
      const failure = error instanceof Error ? error : new Error('Glyph range request failed');
      for (const finish of request.waiters) finish(failure);
    } finally {
      this.activeRequests--;
      this.drain();
    }
  }

  private invalidate(): void {
    this.revision++;
    this.cache.clear();
    this.cachedBytes = 0;

    const pending = [...this.requests.values()];
    this.requests.clear();
    const error = abortError();
    for (const finish of this.capacityWaiters) finish(error);
    for (const request of pending) {
      for (const finish of request.waiters) finish(error);
      request.controller.abort(error);
    }
  }
}
