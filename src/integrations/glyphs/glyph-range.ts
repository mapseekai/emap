import { createAbortScope } from '../../shared/abort-scope';
import { awaitWithSignal } from '../../shared/await-with-signal';
import { type DecodedGlyphRange, decodeGlyphPbf, glyphRangeName } from './glyph-pbf';

const MAX_RANGE_BYTES = 4 * 1024 ** 2;
const RANGE_TIMEOUT_MS = 10_000;
const RETRY_DELAYS_MS = [150, 400];
const NOT_FOUND_TTL_MS = 60_000;
const TRANSIENT_FAILURE_TTL_MS = 5_000;

export interface GlyphRequestParameters {
  readonly url?: string;
  readonly headers?: HeadersInit;
  readonly credentials?: RequestCredentials;
}

/** The HTTP(S) template and optional request transform for the current glyph source. */
export interface GlyphSource {
  readonly url: string;
  readonly transformRequest?: (
    url: string,
  ) => GlyphRequestParameters | undefined | Promise<GlyphRequestParameters | undefined>;
}

interface UnavailableGlyphRange {
  readonly error: Error;
  readonly retryAfterMs: number;
}

class RangeRequestError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
    readonly status?: number,
  ) {
    super(message);
  }
}

function httpUrl(url: string): URL {
  const parsed = new URL(url);
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password
  ) {
    throw new Error('Glyphs URL must be absolute HTTP(S) without embedded credentials');
  }
  return parsed;
}

/** Checks that both substitutions are part of an absolute HTTP(S) request URL. */
export function validateGlyphTemplate(url: string): void {
  const [template] = typeof url === 'string' ? url.split('#', 1) : [''];
  if (!template.includes('{fontstack}') || !template.includes('{range}')) {
    throw new Error('Glyphs URL must include {fontstack} and {range}');
  }
  try {
    httpUrl(template.replaceAll('{fontstack}', 'font').replaceAll('{range}', '0-255'));
  } catch {
    throw new Error('Glyphs URL must be absolute HTTP(S) without embedded credentials');
  }
}

function discardBody(body: ReadableStream<Uint8Array> | null): void {
  void body?.cancel().catch(() => undefined);
}

async function readGlyphBytes(response: Response, signal: AbortSignal): Promise<Uint8Array> {
  const contentEncoding = response.headers.get('content-encoding');
  if (
    (!contentEncoding || contentEncoding.toLowerCase() === 'identity') &&
    Number(response.headers.get('content-length')) > MAX_RANGE_BYTES
  ) {
    discardBody(response.body);
    throw new RangeRequestError('Glyph PBF exceeds the 4 MiB response limit');
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  let bytes = new Uint8Array();
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      const nextLength = length + value.byteLength;
      if (nextLength > MAX_RANGE_BYTES) {
        cancel();
        throw new RangeRequestError('Glyph PBF exceeds the 4 MiB response limit');
      }
      if (nextLength > bytes.byteLength) {
        const grown = new Uint8Array(
          Math.min(MAX_RANGE_BYTES, Math.max(nextLength, 4096, 2 * bytes.byteLength)),
        );
        grown.set(bytes.subarray(0, length));
        bytes = grown;
      }
      bytes.set(value, length);
      length = nextLength;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  return bytes.subarray(0, length);
}

function waitToRetry(delay: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, delay);
    signal.addEventListener('abort', abort, { once: true });
  });
}

async function fetchGlyphRange(
  source: GlyphSource,
  url: string,
  start: number,
  signal: AbortSignal,
): Promise<DecodedGlyphRange> {
  let parameters: GlyphRequestParameters | undefined;
  let requestUrl: string;
  try {
    if (source.transformRequest) {
      parameters = await awaitWithSignal(Promise.resolve(source.transformRequest(url)), signal);
    }
    requestUrl = parameters?.url ?? url;
    httpUrl(requestUrl);
  } catch {
    signal.throwIfAborted();
    throw new RangeRequestError('Could not prepare the HTTP(S) glyph request');
  }

  let pending: Promise<Response> | undefined;
  let response: Response;
  try {
    pending = fetch(requestUrl, {
      signal,
      headers: parameters?.headers,
      credentials: parameters?.credentials,
    });
    response = await awaitWithSignal(pending, signal);
  } catch {
    if (signal.aborted) {
      void pending?.then(
        (late) => discardBody(late.body),
        () => {},
      );
      signal.throwIfAborted();
    }
    throw new RangeRequestError('Glyph network request failed', true);
  }
  if (signal.aborted || !response.ok) {
    discardBody(response.body);
    signal.throwIfAborted();
    throw new RangeRequestError(
      `Glyph request returned HTTP ${response.status}`,
      response.status === 429 || response.status >= 500,
      response.status,
    );
  }

  let bytes: Uint8Array;
  try {
    bytes = await readGlyphBytes(response, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof RangeRequestError) throw error;
    throw new RangeRequestError('Could not read glyph response', true);
  }
  signal.throwIfAborted();
  return decodeGlyphPbf(bytes, start);
}

/** Loads a complete range. Failed requests carry a redacted diagnostic and negative-cache lifetime. */
export async function requestGlyphRange(
  source: GlyphSource,
  fontStack: readonly string[],
  start: number,
  ownerSignal: AbortSignal,
): Promise<DecodedGlyphRange | UnavailableGlyphRange> {
  const range = glyphRangeName(start);
  let url: string;
  let origin: string;
  try {
    const encodedStack = fontStack.map((name) => encodeURIComponent(name)).join(',');
    url = source.url.replaceAll('{fontstack}', encodedStack).replaceAll('{range}', range);
    origin = httpUrl(url).origin;
  } catch {
    return {
      error: new Error(`Glyph range ${range} could not form a valid HTTP(S) request URL`),
      retryAfterMs: Infinity,
    };
  }

  const deadline = new AbortController();
  const scope = createAbortScope([ownerSignal, deadline.signal]);
  const { signal } = scope;
  const timeout = setTimeout(() => {
    deadline.abort(new DOMException('Glyph request timed out', 'TimeoutError'));
  }, RANGE_TIMEOUT_MS);
  try {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        return await fetchGlyphRange(source, url, start, signal);
      } catch (error) {
        signal.throwIfAborted();
        const requestError = error instanceof RangeRequestError ? error : undefined;
        const delay = RETRY_DELAYS_MS[attempt];
        if (requestError?.retryable && delay !== undefined) {
          await waitToRetry(delay, signal);
          continue;
        }
        let retryAfterMs = Infinity;
        if (requestError?.retryable) retryAfterMs = TRANSIENT_FAILURE_TTL_MS;
        if (requestError?.status === 404) retryAfterMs = NOT_FOUND_TTL_MS;
        const detail = error instanceof Error ? error.message : 'Invalid glyph PBF';
        return {
          error: new Error(`Glyph range ${range} at ${origin} failed. ${detail}`),
          retryAfterMs,
        };
      }
    }
  } catch (error) {
    ownerSignal.throwIfAborted();
    if (!deadline.signal.aborted) throw error;
    return {
      error: new Error(`Glyph range ${range} at ${origin} failed. Glyph request timed out`),
      retryAfterMs: TRANSIENT_FAILURE_TTL_MS,
    };
  } finally {
    clearTimeout(timeout);
    scope.dispose();
  }
}
