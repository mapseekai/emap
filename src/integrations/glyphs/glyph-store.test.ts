import { PbfWriter } from 'pbf';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GlyphStore, validateGlyphTemplate } from './glyph-store';

const source = { url: 'https://example.test/fonts/{fontstack}/{range}.pbf?access_token=private' };
const fontStack = ['First Face', 'Second Face'];
const stores: GlyphStore[] = [];

function glyphResponse(
  start: number,
  { id = start, advance = 13, dimension = 1, glyphCount = 1 } = {},
): Response {
  const bitmap = new Uint8Array((dimension + 6) ** 2).fill(191);
  const pbf = new PbfWriter();
  pbf.writeMessage(
    1,
    (code, font) => {
      font.writeStringField(1, 'Canonical Font Name');
      font.writeStringField(2, `${start}-${start + 255}`);
      for (let offset = 0; offset < glyphCount; offset++) {
        font.writeMessage(
          3,
          (character, glyph) => {
            glyph.writeVarintField(1, character);
            glyph.writeBytesField(2, bitmap);
            glyph.writeVarintField(3, dimension);
            glyph.writeVarintField(4, dimension);
            glyph.writeSVarintField(5, -2);
            glyph.writeSVarintField(6, -11);
            glyph.writeVarintField(7, advance);
          },
          code + offset,
        );
      }
    },
    id,
  );
  return new Response(new Uint8Array(pbf.finish()));
}

function deferredFetch() {
  const requests: Array<{
    readonly signal?: AbortSignal | null;
    readonly response: PromiseWithResolvers<Response>;
  }> = [];
  const fetch = vi.fn((_url: string, options?: RequestInit) => {
    const response = Promise.withResolvers<Response>();
    requests.push({ signal: options?.signal, response });
    return response.promise;
  });
  vi.stubGlobal('fetch', fetch);
  return { requests, fetch };
}

function createStore() {
  const report = vi.fn();
  const store = new GlyphStore(source, report);
  stores.push(store);
  return { store, report };
}

afterEach(() => {
  for (const store of stores) store.dispose();
  stores.length = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('online glyph range store', () => {
  it('requires HTTP(S) substitution templates without URL credentials', () => {
    expect(() => validateGlyphTemplate(source.url)).not.toThrow();
    for (const invalid of [
      '/fonts/{fontstack}/{range}',
      'blob:https://example.test/{fontstack}/{range}',
      'https://user:private@example.test/{fontstack}/{range}',
      'https://example.test/{fontstack}#{range}',
      'https://example.test/{range}',
    ]) {
      let failure: Error | undefined;
      try {
        validateGlyphTemplate(invalid);
      } catch (error) {
        if (error instanceof Error) failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      expect(failure?.message).not.toContain('private');
    }
  });

  it('reports one missing-source diagnostic on demand', async () => {
    const report = vi.fn();
    const store = new GlyphStore(undefined, report);
    stores.push(store);
    expect(report).not.toHaveBeenCalled();
    const signal = new AbortController().signal;
    await store.load(fontStack, 65, signal);
    await store.load(fontStack, 256, signal);
    expect(store.get(fontStack, 256)).toBeNull();
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('requests a supplementary range, forwards transforms, and keys on fontstack order', async () => {
    const { store, report } = createStore();
    const fetch = vi.fn(async () => glyphResponse(128512));
    vi.stubGlobal('fetch', fetch);
    const transformRequest = vi.fn(async (url: string) => ({
      url: url.replace('example.test', 'cdn.test'),
      headers: { 'x-glyphs': 'yes' },
      credentials: 'include' as const,
    }));
    store.setSource({ ...source, transformRequest });
    const codePoint = '😀'.codePointAt(0) ?? 0;
    const signal = new AbortController().signal;
    await Promise.all([
      store.load(fontStack, codePoint, signal),
      store.load(fontStack, 128513, signal),
    ]);
    expect(transformRequest).toHaveBeenCalledExactlyOnceWith(
      'https://example.test/fonts/First%20Face,Second%20Face/128512-128767.pbf?access_token=private',
    );
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://cdn.test/fonts/First%20Face,Second%20Face/128512-128767.pbf?access_token=private',
      { signal: expect.any(AbortSignal), headers: { 'x-glyphs': 'yes' }, credentials: 'include' },
    );
    expect(store.get(fontStack, codePoint)).toMatchObject({ id: 128512, left: -2 });
    expect(store.get(fontStack, 128513)).toBeNull();
    expect(store.get(fontStack, 0xd83d)).toBeNull();
    expect(store.bytes).toBe(49);
    await store.load(fontStack, 128513, signal);
    expect(fetch).toHaveBeenCalledTimes(1);
    await store.load([...fontStack].reverse(), codePoint, signal);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(report).not.toHaveBeenCalled();
  });

  it('rejects a transformed credential URL and redacts diagnostic credentials', async () => {
    const { store, report } = createStore();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    store.setSource({
      ...source,
      transformRequest: () => ({ url: 'https://secret:password@cdn.test/fonts?token=xyz' }),
    });
    await store.load(fontStack, 65, new AbortController().signal);
    expect(fetch).not.toHaveBeenCalled();
    expect(store.get(fontStack, 65)).toBeNull();
    const diagnostics = report.mock.calls.map(([error]) => error.message);
    expect(diagnostics).toEqual([
      'Glyph range 0-255 at https://example.test failed. Could not prepare the HTTP(S) glyph request',
    ]);
  });

  it('cancels a shared fetch only when its last waiter leaves', async () => {
    const { store } = createStore();
    const { requests, fetch } = deferredFetch();
    const first = new AbortController();
    const second = new AbortController();
    const shared = store.load(fontStack, 65, first.signal);
    const other = store.load(fontStack, 66, second.signal);
    const cancelled = expect(shared).rejects.toHaveProperty('name', 'AbortError');
    first.abort(new Error('host cancellation'));
    await cancelled;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(requests[0].signal?.aborted).toBe(false);
    requests[0].response.resolve(glyphResponse(0, { id: 66 }));
    await other;
    expect(store.get(fontStack, 66)?.id).toBe(66);

    const next = new AbortController();
    const final = store.load(fontStack, 256, next.signal);
    const finalCancelled = expect(final).rejects.toHaveProperty('name', 'AbortError');
    next.abort();
    await finalCancelled;
    expect(requests[1].signal?.aborted).toBe(true);
    requests[1].response.resolve(glyphResponse(256));
    expect(store.get(fontStack, 256)).toBeUndefined();
  });

  it('ignores late results after a source change and releases glyphs on disposal', async () => {
    const { store, report } = createStore();
    const { requests, fetch } = deferredFetch();
    const signal = new AbortController().signal;
    const oldLoad = store.load(fontStack, 65, signal);
    const aborted = expect(oldLoad).rejects.toHaveProperty('name', 'AbortError');
    const generation = store.generation;
    store.setSource({ ...source });
    expect(store.generation).toBe(generation);
    store.setSource({ url: source.url.replace('example.test', 'second.test') });
    await aborted;
    expect(store.generation).toBe(generation + 1);
    const newLoad = store.load(fontStack, 65, signal);
    requests[1].response.resolve(glyphResponse(0, { id: 65, advance: 15 }));
    await newLoad;
    requests[0].response.resolve(glyphResponse(0, { id: 65, advance: 9 }));
    await Promise.resolve();
    expect(store.get(fontStack, 65)?.advance).toBe(15);
    expect(report).not.toHaveBeenCalled();

    const unfinished = store.load(fontStack, 256, signal);
    const disposed = expect(unfinished).rejects.toHaveProperty('name', 'AbortError');
    store.dispose();
    await disposed;
    expect(requests[2].signal?.aborted).toBe(true);
    requests[2].response.resolve(glyphResponse(256));
    await Promise.resolve();
    expect(store.bytes).toBe(0);
    expect(store.get(fontStack, 65)).toBeNull();
    await expect(store.load(fontStack, 65, signal)).rejects.toHaveProperty('name', 'AbortError');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('abandons a pending async request transform on source change', async () => {
    const { store } = createStore();
    const transform = Promise.withResolvers<{ url: string }>();
    store.setSource({ ...source, transformRequest: () => transform.promise });
    const fetch = vi.fn(async () => glyphResponse(0, { id: 66 }));
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    const current = store.load(fontStack, 65, signal);
    const cancelled = expect(current).rejects.toHaveProperty('name', 'AbortError');
    store.setSource(source);
    await cancelled;
    await store.load(fontStack, 66, signal);
    transform.resolve({ url: 'https://stale.test/unexpected' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(store.get(fontStack, 66)?.id).toBe(66);
  });

  it('limits active fetches and admits more ranges as pending jobs complete', async () => {
    const { store } = createStore();
    const { requests, fetch } = deferredFetch();
    const controllers = Array.from({ length: 257 }, () => new AbortController());
    const codes = controllers.map((_, index) => 0x10000 + index * 256);
    const work = controllers.map(({ signal }, index) =>
      store.load(fontStack, codes[index], signal),
    );
    const tail = Promise.allSettled(work.slice(1));
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(work[256]).toBeUndefined();
    expect(store.get(fontStack, codes[256])).toBeUndefined();
    const cancelled = new AbortController();
    const cancellation = expect(store.waitForCapacity(cancelled.signal)).rejects.toHaveProperty(
      'name',
      'AbortError',
    );
    cancelled.abort();
    await cancellation;
    const capacity = vi.fn();
    const available = store.waitForCapacity(controllers[256].signal).then(capacity);
    await Promise.resolve();
    expect(capacity).not.toHaveBeenCalled();
    requests[0].response.resolve(glyphResponse(codes[0]));
    await Promise.all([work[0], available]);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(capacity).toHaveBeenCalledOnce();
    expect(store.get(fontStack, codes[0])?.id).toBe(codes[0]);
    expect(store.get(fontStack, codes[256])).toBeUndefined();
    store.dispose();
    await tail;
    for (const { response } of requests.slice(1)) response.resolve(new Response());
  });

  it.each(['owner cancellation', 'deadline'] as const)(
    'cancels a stalled body on %s and admits the healthy queued range after cleanup',
    async (reason) => {
      vi.useFakeTimers();
      const { store, report } = createStore();
      const stalled = Array.from({ length: 4 }, () => {
        const cancel = vi.fn();
        const body = new ReadableStream<Uint8Array>({ cancel });
        return { body, cancel };
      });
      let releasedBeforeHealthyFetch = false;
      const fetch = vi.fn(async (url: string, _options?: RequestInit) => {
        const start = Number(url.match(/\/(\d+)-\d+\.pbf/)?.[1]);
        if (start === 0) {
          releasedBeforeHealthyFetch = stalled.some(
            ({ body, cancel }) => !body.locked && cancel.mock.calls.length > 0,
          );
          return glyphResponse(0, { id: 65 });
        }
        return new Response(stalled[start / 256 - 1].body);
      });
      vi.stubGlobal('fetch', fetch);
      const owners = stalled.map(() => new AbortController());
      const waiting = owners.map(({ signal }, index) =>
        store.load(fontStack, (index + 1) * 256, signal),
      );
      const healthy = store.load(fontStack, 65, new AbortController().signal);
      void Promise.allSettled([...waiting, healthy]);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch).toHaveBeenCalledTimes(4);
      expect(stalled.every(({ body }) => body.locked)).toBe(true);

      if (reason === 'owner cancellation') {
        owners[0].abort();
        await expect(waiting[0]).rejects.toHaveProperty('name', 'AbortError');
        await vi.advanceTimersByTimeAsync(0);
      } else {
        await vi.advanceTimersByTimeAsync(9_999);
        expect(fetch).toHaveBeenCalledTimes(4);
        await vi.advanceTimersByTimeAsync(1);
      }

      expect(fetch).toHaveBeenCalledTimes(5);
      await healthy;
      expect(releasedBeforeHealthyFetch).toBe(true);
      expect(stalled[0].cancel).toHaveBeenCalledOnce();
      expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
      expect(store.get(fontStack, 65)?.id).toBe(65);
      if (reason === 'owner cancellation') {
        expect(store.get(fontStack, 256)).toBeUndefined();
        expect(report).not.toHaveBeenCalled();
      } else {
        expect(store.get(fontStack, 256)).toBeNull();
        expect(report.mock.calls[0][0].message).toBe(
          'Glyph range 256-511 at https://example.test failed. Glyph request timed out',
        );
        await vi.advanceTimersByTimeAsync(5_000);
        expect(store.get(fontStack, 256)).toBeUndefined();
      }
    },
  );

  it('keeps one deadline across the request transform and fetch, discarding a late response', async () => {
    vi.useFakeTimers();
    const { store } = createStore();
    const { requests, fetch } = deferredFetch();
    const transform = Promise.withResolvers<undefined>();
    store.setSource({ ...source, transformRequest: () => transform.promise });
    const loading = store.load(fontStack, 65, new AbortController().signal);
    void Promise.allSettled([loading]);
    await vi.advanceTimersByTimeAsync(9_900);
    expect(fetch).not.toHaveBeenCalled();
    transform.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(100);
    expect(requests[0].signal?.aborted).toBe(true);
    await loading;
    expect(store.get(fontStack, 65)).toBeNull();

    const cancel = vi.fn();
    requests[0].response.resolve(new Response(new ReadableStream({ cancel })));
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('uses a time-limited negative cache for 404 and bounded retry for transient responses', async () => {
    vi.useFakeTimers();
    const { store, report } = createStore();
    const fetch = vi
      .fn(async () => glyphResponse(0, { id: 65 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockRejectedValueOnce(new Error('raw request secret'))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    await store.load(fontStack, 65, signal);
    expect(store.get(fontStack, 65)).toBeNull();
    await store.load(fontStack, 66, signal);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);

    const transient = store.load(fontStack, 65, signal);
    await vi.runAllTimersAsync();
    await transient;
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(report).toHaveBeenCalledTimes(2);
    expect(report.mock.calls.map(([error]) => error.message)).toEqual([
      'Glyph range 0-255 at https://example.test failed. Glyph request returned HTTP 404',
      'Glyph range 0-255 at https://example.test failed. Glyph request returned HTTP 503',
    ]);
    await vi.advanceTimersByTimeAsync(5_000);
    await store.load(fontStack, 65, signal);
    expect(store.get(fontStack, 65)?.id).toBe(65);
  });

  it('cancels a response when its decoded stream exceeds the actual byte budget', async () => {
    const { store, report } = createStore();
    const cancel = vi.fn();
    const chunk = new Uint8Array(1024 ** 2);
    const stream = new ReadableStream({
      start(controller) {
        for (let index = 0; index < 5; index++) controller.enqueue(chunk);
      },
      cancel,
    });
    const response = new Response(stream, {
      headers: { 'content-encoding': 'gzip', 'content-length': '20' },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response),
    );
    await store.load(fontStack, 65, new AbortController().signal);
    expect(cancel).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('4 MiB') }),
    );
    expect(store.get(fontStack, 65)).toBeNull();
    expect(store.bytes).toBe(0);
  });

  it('evicts older ranges when decoded glyph bitmaps reach 16 MiB', async () => {
    const { store } = createStore();
    const fetch = vi.fn(async (url: string) => {
      const start = Number(url.match(/\/(\d+)-\d+\.pbf/)?.[1]);
      return glyphResponse(start, { dimension: 250, glyphCount: 56 });
    });
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    for (let start = 0; start < 1280; start += 256) {
      await store.load(fontStack, start, signal);
    }
    expect(store.bytes).toBe(4 * 56 * 256 ** 2);
    expect(store.get(fontStack, 0)).toBeUndefined();
    expect(store.get(fontStack, 256)?.id).toBe(256);
    expect(store.get(fontStack, 1024)?.id).toBe(1024);
  });

  it('retains a bounded number of ranges and evicts the least recently used range', async () => {
    const { store } = createStore();
    const fetch = vi.fn(async () => new Response());
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    for (let range = 0; range < 256; range++) {
      await store.load(fontStack, 0x10000 + range * 256, signal);
    }
    expect(store.get(fontStack, 0x10000)).toBeNull();
    await store.load(fontStack, 0x20000, signal);
    expect(store.get(fontStack, 0x10000)).toBeNull();
    expect(store.get(fontStack, 0x10100)).toBeUndefined();
    expect(store.get(fontStack, 0x20000)).toBeNull();
  });
});
