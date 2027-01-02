import type { Glyph, GlyphProvider } from '../../../domain/style/glyph';
import type { SdfAtlasPage, SdfTextRaster } from '../../../domain/style/label-frame';
import { createAbortScope } from '../../../shared/abort-scope';
import { sampleCanvasColor } from '../../../shared/canvas-color';
import type { LabelOptions } from '../../map/label';
import {
  type GlyphMetrics,
  GLYPH_ATLAS_PADDING,
  GLYPH_BORDER,
  labelCodePointLines,
  layoutGlyphs,
  SDF_RANGE,
} from './sdf-layout';
import type { LabelAtlasProvider, LabelTextRequest } from './text-types';

type Rect = readonly [number, number, number, number];
type Color = ReturnType<typeof sampleCanvasColor>;

interface Shelf {
  x: number;
  y: number;
  rowHeight: number;
}
interface Page extends SdfAtlasPage {
  updates: { version: number; rect: Rect }[];
  shelf: Shelf;
  used: number;
  keys: Set<string>;
}
interface PackedGlyph extends GlyphMetrics {
  page: Page;
  rect: Rect;
}
interface Reservation {
  page: Page | null;
  shelf: Shelf;
  glyphs: { key: string; glyph: Glyph; rect: Rect }[];
}
interface RangeRequest {
  stack: readonly string[];
  codePoint: number;
  attempt: RangeAttempt;
  onReady?: () => void;
}
interface RangeAttempt {
  count: number;
  retryAt?: number;
  task?: Promise<void>;
}
interface RangeRequests {
  signal: AbortSignal;
  generation: number;
  attempted: Map<string, RangeAttempt>;
  deferred: Map<string, RangeRequest>;
  pending: number;
  scope?: ReturnType<typeof createAbortScope>;
  retry?: Promise<void>;
}

const SIZE = 1024;
const MAX_PAGES = 4;
const MAX_ANALYSES = 4096;
const MAX_RASTERS = 4096;
const MAX_GLYPH_QUADS = 65536;
const MAX_ATTEMPTED_RANGES = 8192;
const MAX_RANGE_ATTEMPTS = 2;
const FILL_COLOR = '#243447';
const HALO_COLOR = '#ffffff';

function newShelf(): Shelf {
  return { x: 1, y: 1, rowHeight: 0 };
}

function reserve(shelf: Shelf, width: number, height: number): Rect | null {
  const wraps = shelf.x + width + 1 > SIZE;
  const x = wraps ? 1 : shelf.x;
  const y = wraps ? shelf.y + shelf.rowHeight + 1 : shelf.y;
  if (x + width + 1 > SIZE || y + height + 1 > SIZE) return null;
  shelf.x = x + width + 1;
  shelf.y = y;
  shelf.rowHeight = wraps ? height : Math.max(shelf.rowHeight, height);
  return [x, y, width, height];
}

function glyphKey(stackKey: string, id: number): string {
  return stackKey + ':' + id;
}

function rasterKey(text: string, stackKey: string, options: LabelOptions): string {
  return JSON.stringify([
    text,
    stackKey,
    options.fontSize ?? 14,
    options.haloWidth ?? 1.5,
    options.color ?? FILL_COLOR,
    options.haloColor ?? HALO_COLOR,
  ]);
}

export class SdfLabelAtlas implements LabelAtlasProvider {
  private readonly defaultFontStack: readonly string[];
  private generationSeen: number;
  private pageGeneration = 0;
  private lifetime = new AbortController();
  private loads = new WeakMap<AbortSignal, RangeRequests>();
  private readonly analyses = new Map<string, ReturnType<typeof labelCodePointLines>>();
  private readonly packed = new Map<string, PackedGlyph>();
  private readonly rasters = new Map<string, SdfTextRaster>();
  private readonly pages: Page[] = [];
  private readonly pinned = new Set<Page>();
  private readonly colors = new Map<string, Color>();
  private sample?: CanvasRenderingContext2D;
  private clock = 0;
  private rasterGlyphs = 0;
  private frameGlyphs = 0;
  private missingLabels = 0;
  private unsupportedLabels = 0;
  private pendingLabels = 0;
  private disposed = false;

  constructor(
    private readonly store: GlyphProvider,
    defaultFontStack: readonly string[],
    private readonly document: Document,
  ) {
    this.generationSeen = store.generation;
    this.defaultFontStack = [...defaultFontStack];
  }

  get generation(): number {
    return this.store.generation;
  }

  pendingRanges(signal: AbortSignal): number {
    const session = this.loads.get(signal);
    return session && !signal.aborted && session.generation === this.generation
      ? session.pending + session.deferred.size
      : 0;
  }

  get bytes(): number {
    return this.pages.length * SIZE * SIZE;
  }

  get pageCount(): number {
    return this.pages.length;
  }

  get diagnostics() {
    return {
      glyphCount: this.packed.size,
      frameGlyphs: this.frameGlyphs,
      missingLabels: this.missingLabels,
      unsupportedLabels: this.unsupportedLabels,
      pendingLabels: this.pendingLabels,
    };
  }

  begin(): void {
    this.refreshSource();
    this.pinned.clear();
    this.frameGlyphs = this.missingLabels = this.unsupportedLabels = this.pendingLabels = 0;
  }

  private refreshSource(): void {
    if (this.generationSeen !== this.generation) {
      this.clear();
      this.generationSeen = this.generation;
    }
  }

  private lines(text: string): ReturnType<typeof labelCodePointLines> {
    if (text.length > 1024) return null;
    let lines = this.analyses.get(text);
    if (lines !== undefined) return lines;
    lines = labelCodePointLines(text);
    if (this.analyses.size === MAX_ANALYSES)
      this.analyses.delete(this.analyses.keys().next().value!);
    this.analyses.set(text, lines);
    return lines;
  }

  async prepare(
    requests: readonly LabelTextRequest[],
    signal: AbortSignal,
    onRangeReady?: () => void,
    onRangeRetryAt?: (retryAt: number) => void,
  ): Promise<void> {
    signal.throwIfAborted();
    if (this.disposed) return;
    this.refreshSource();
    let session = this.loads.get(signal);
    if (!session) {
      session = {
        signal,
        generation: this.generation,
        attempted: new Map(),
        deferred: new Map(),
        pending: 0,
      };
      this.loads.set(signal, session);
    }
    const batch = new Set<Promise<void>>();
    for (const { text, options } of requests) {
      const stack = options.fontStack ?? this.defaultFontStack;
      const stackKey = JSON.stringify(stack);
      if (this.rasters.has(rasterKey(text, stackKey, options))) continue;
      const lines = this.lines(text);
      if (!lines) continue;
      for (const line of lines) {
        for (const codePoint of line) {
          const range = glyphKey(stackKey, Math.floor(codePoint / 256));
          const attempt = session.attempted.get(range);
          if (attempt?.task) {
            batch.add(attempt.task);
            continue;
          }
          if (
            session.deferred.has(range) ||
            (!attempt && session.attempted.size >= MAX_ATTEMPTED_RANGES) ||
            this.packed.has(glyphKey(stackKey, codePoint))
          )
            continue;

          const glyph = this.store.get(stack, codePoint);
          if (glyph !== undefined) {
            const retryAt =
              glyph === null ? this.store.getRangeRetryAt(stack, codePoint) : undefined;
            if (attempt) attempt.retryAt = retryAt;
            if (retryAt !== undefined) {
              if (!attempt) session.attempted.set(range, { count: 0, retryAt });
              onRangeRetryAt?.(retryAt);
            }
            continue;
          }

          const retryAt = attempt?.retryAt;
          if (retryAt !== undefined && retryAt > Date.now()) {
            onRangeRetryAt?.(retryAt);
            continue;
          }
          if (retryAt === undefined && attempt && attempt.count >= MAX_RANGE_ATTEMPTS) continue;

          const nextAttempt = attempt ?? { count: 0 };
          session.attempted.set(range, nextAttempt);
          const request = { stack, codePoint, attempt: nextAttempt, onReady: onRangeReady };
          const task = this.loadRange(session, request);
          if (task) batch.add(task);
          else session.deferred.set(range, request);
        }
      }
    }
    if (session.deferred.size) {
      session.retry ??= this.retryDeferred(session);
      batch.add(session.retry);
    }
    await Promise.all(batch);
  }

  private loadRange(session: RangeRequests, request: RangeRequest) {
    const scope = (session.scope ??= createAbortScope([session.signal, this.lifetime.signal]));
    const loaded = this.store.load(request.stack, request.codePoint, scope.signal);
    if (!loaded) return undefined;

    const { attempt } = request;
    // Expiry retries use the store's backoff independently of the eviction re-read budget.
    if (attempt.retryAt === undefined) attempt.count++;
    attempt.retryAt = undefined;
    session.pending++;
    const task = loaded
      .then(() => {
        if (!scope.signal.aborted && this.generation === session.generation) {
          attempt.retryAt = this.store.getRangeRetryAt(request.stack, request.codePoint);
          request.onReady?.();
        }
      })
      .finally(() => {
        attempt.task = undefined;
        session.pending--;
        this.releaseRangeScope(session);
      });
    attempt.task = task;
    return task;
  }

  private async retryDeferred(session: RangeRequests): Promise<void> {
    const scope = (session.scope ??= createAbortScope([session.signal, this.lifetime.signal]));
    const admitted: Promise<void>[] = [];
    try {
      while (session.deferred.size) {
        await this.store.waitForCapacity(scope.signal);
        scope.signal.throwIfAborted();
        if (session.generation !== this.generation) return;
        for (const [key, request] of session.deferred) {
          const task = this.loadRange(session, request);
          if (!task) break;
          session.deferred.delete(key);
          // Observe cancellation while the remaining ranges wait for their slots.
          void task.catch(() => {});
          admitted.push(task);
        }
      }
    } finally {
      session.deferred.clear();
      session.retry = undefined;
      this.releaseRangeScope(session);
    }
    await Promise.all(admitted);
  }

  private releaseRangeScope(session: RangeRequests): void {
    if (session.pending || session.retry) return;
    session.scope?.dispose();
    session.scope = undefined;
  }

  private readLayout(
    text: string,
    options: LabelOptions,
    stack: readonly string[],
    stackKey: string,
  ) {
    const lines = this.lines(text);
    if (!lines) {
      this.unsupportedLabels++;
      return null;
    }
    const layout = layoutGlyphs<PackedGlyph | Glyph>(
      lines,
      (id) => this.packed.get(glyphKey(stackKey, id)) ?? this.store.get(stack, id),
      options.fontSize ?? 14,
      options.haloWidth ?? 1.5,
    );
    if (layout.status === 'ready') return layout;
    if (layout.status === 'missing') this.missingLabels++;
    if (layout.status === 'pending') this.pendingLabels++;
    return null;
  }

  measure(text: string, options: LabelOptions, _dpr: number) {
    if (this.disposed) return null;
    this.refreshSource();
    const stack = options.fontStack ?? this.defaultFontStack;
    const stackKey = JSON.stringify(stack);
    const layout =
      this.rasters.get(rasterKey(text, stackKey, options)) ??
      this.readLayout(text, options, stack, stackKey);
    return layout && { width: layout.width, height: layout.height };
  }

  get(text: string, options: LabelOptions, _dpr: number): SdfTextRaster | null {
    if (this.disposed) return null;
    this.refreshSource();
    const stack = options.fontStack ?? this.defaultFontStack;
    const stackKey = JSON.stringify(stack);
    const key = rasterKey(text, stackKey, options);
    const cached = this.rasters.get(key);
    if (cached) {
      if (this.frameGlyphs + cached.glyphs.length > MAX_GLYPH_QUADS) return null;
      this.rasters.delete(key);
      this.rasters.set(key, cached);
      this.pin(cached);
      return cached;
    }
    const layout = this.readLayout(text, options, stack, stackKey);
    if (!layout || this.frameGlyphs + layout.glyphs.length > MAX_GLYPH_QUADS) return null;
    const existing = new Set<Page>();
    const missing = new Map<string, Glyph>();
    for (const { glyph } of layout.glyphs) {
      if ('page' in glyph) existing.add(glyph.page);
      else missing.set(glyphKey(stackKey, glyph.id), glyph);
    }
    const color = this.color(options.color ?? FILL_COLOR, FILL_COLOR);
    const haloColor = this.color(options.haloColor ?? HALO_COLOR, HALO_COLOR);
    if (missing.size && !this.install(missing, existing)) return null;
    const haloWidth = options.haloWidth ?? 1.5;
    const rangeCss = (SDF_RANGE / 24) * (options.fontSize ?? 14);
    const raster: SdfTextRaster = {
      mode: 'sdf',
      width: layout.width,
      height: layout.height,
      glyphs: layout.glyphs.map(({ glyph, plane }) => {
        const entry = this.packed.get(glyphKey(stackKey, glyph.id))!;
        return {
          page: entry.page,
          generation: entry.page.generation,
          rect: entry.rect,
          plane,
          rangeCss,
        };
      }),
      color,
      haloColor,
      haloWidth,
    };
    this.rasters.set(key, raster);
    this.rasterGlyphs += raster.glyphs.length;
    while (this.rasters.size > MAX_RASTERS || this.rasterGlyphs > MAX_GLYPH_QUADS) {
      const [key, old] = this.rasters.entries().next().value!;
      this.rasters.delete(key);
      this.rasterGlyphs -= old.glyphs.length;
    }
    this.pin(raster);
    return raster;
  }

  private pin(raster: SdfTextRaster): void {
    this.frameGlyphs += raster.glyphs.length;
    for (const { page } of raster.glyphs) {
      const atlasPage = page as Page;
      this.pinned.add(atlasPage);
      atlasPage.used = ++this.clock;
    }
  }

  private color(value: string, fallback: string): Color {
    const key = JSON.stringify([value, fallback]);
    const cached = this.colors.get(key);
    if (cached) return cached;
    if (!this.sample) {
      const canvas = this.document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('SDF text needs a CSS color parser.');
      this.sample = ctx;
    }
    const result = sampleCanvasColor(this.sample, value, fallback);
    if (this.colors.size === 256) this.colors.clear();
    this.colors.set(key, result);
    return result;
  }

  private createPage(): Page {
    return {
      data: new Uint8Array(SIZE * SIZE),
      width: SIZE,
      height: SIZE,
      generation: ++this.pageGeneration,
      version: 0,
      updates: [],
      shelf: newShelf(),
      used: 0,
      keys: new Set(),
    };
  }

  private install(missing: Map<string, Glyph>, existing: Set<Page>): boolean {
    const reservations: Reservation[] = this.pages.map((page) => ({
      page,
      shelf: { ...page.shelf },
      glyphs: [],
    }));
    for (const [key, glyph] of missing) {
      const width = glyph.width + 2 * (GLYPH_BORDER + GLYPH_ATLAS_PADDING);
      const height = glyph.height + 2 * (GLYPH_BORDER + GLYPH_ATLAS_PADDING);
      let rect: Rect | null = null;
      let slot: Reservation | undefined;
      for (const candidate of reservations) {
        rect = reserve(candidate.shelf, width, height);
        if (rect) {
          slot = candidate;
          break;
        }
      }
      if (!slot) {
        let index = reservations.length;
        if (index === MAX_PAGES) {
          let oldest = Infinity;
          for (let i = 0; i < reservations.length; i++) {
            const { page, glyphs } = reservations[i];
            if (!page || glyphs.length || this.pinned.has(page) || existing.has(page)) continue;
            if (page.used < oldest) {
              index = i;
              oldest = page.used;
            }
          }
          if (index === MAX_PAGES) return false;
        }
        slot = { page: null, shelf: newShelf(), glyphs: [] };
        reservations[index] = slot;
        rect = reserve(slot.shelf, width, height);
      }
      if (!rect) return false;
      slot.glyphs.push({ key, glyph, rect });
    }
    for (let i = 0; i < reservations.length; i++) {
      const slot = reservations[i];
      if (!slot.glyphs.length) continue;
      const page = slot.page ?? this.createPage();
      const previous = this.pages[i];
      if (previous && previous !== page) this.removePage(previous);
      this.pages[i] = page;
      page.shelf = slot.shelf;
      for (const { key, glyph, rect } of slot.glyphs) {
        const [x, y, width, height] = rect;
        const bitmapWidth = width - 2 * GLYPH_ATLAS_PADDING;
        const bitmapHeight = height - 2 * GLYPH_ATLAS_PADDING;
        for (let row = 0; row < bitmapHeight; row++)
          page.data.set(
            glyph.bitmap.subarray(row * bitmapWidth, (row + 1) * bitmapWidth),
            (y + row + GLYPH_ATLAS_PADDING) * SIZE + x + GLYPH_ATLAS_PADDING,
          );
        const { bitmap, ...metrics } = glyph;
        this.packed.set(key, { ...metrics, page, rect });
        page.keys.add(key);
        page.updates.push({ version: ++page.version, rect });
        if (page.updates.length > 128) page.updates.shift();
      }
    }
    return true;
  }

  private removePage(page: Page): void {
    // Old frames may still be used by FastNAV. Never overwrite a retired page's bytes.
    for (const key of page.keys) this.packed.delete(key);
    for (const [key, raster] of this.rasters) {
      if (raster.glyphs.some((glyph) => glyph.page === page)) {
        this.rasters.delete(key);
        this.rasterGlyphs -= raster.glyphs.length;
      }
    }
  }

  clear(): void {
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.loads = new WeakMap();
    this.analyses.clear();
    this.rasters.clear();
    this.packed.clear();
    this.pinned.clear();
    this.pages.length = 0;
    this.generationSeen = this.generation;
    this.rasterGlyphs =
      this.frameGlyphs =
      this.missingLabels =
      this.unsupportedLabels =
      this.pendingLabels =
        0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clear();
    this.colors.clear();
    if (this.sample) {
      this.sample.canvas.width = this.sample.canvas.height = 0;
      this.sample = undefined;
    }
  }
}
