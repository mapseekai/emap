// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { decodeGlyphPbf } from '../../../integrations/glyphs/glyph-pbf';
import type { Glyph } from '../../../domain/style/glyph';
import { GlyphStore } from '../../../integrations/glyphs/glyph-store';
import { SdfLabelAtlas } from './atlas';

const noto = decodeGlyphPbf(readFileSync('test/fixtures/glyphs/NotoCJK/0-255.pbf'), 0).glyphs;
const options = { fontSize: 24, haloWidth: 0 };

beforeEach(() => {
  const prototype: { getContext(id: '2d'): CanvasRenderingContext2D | null } =
    HTMLCanvasElement.prototype;
  vi.spyOn(prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return {
      canvas: this,
      clearRect() {},
      fillRect() {},
      getImageData: () => ({ data: [36, 52, 71, 255] }),
    } as unknown as CanvasRenderingContext2D;
  });
});
afterEach(() => vi.restoreAllMocks());

function store(read: (id: number) => Glyph | null | undefined) {
  return {
    generation: 0,
    get: (_stack: readonly string[], id: number) => read(id),
    getRangeRetryAt: () => undefined,
    load: vi.fn(async () => {}),
    waitForCapacity: vi.fn(async () => {}),
  };
}

function glyph(id: number, byte: number, size = 8): Glyph {
  return {
    id,
    width: size,
    height: size,
    left: 0,
    top: 0,
    advance: size,
    bitmap: new Uint8Array((size + 6) ** 2).fill(byte),
  };
}

it('uses the real PBF bearing and advance, with a border on the bitmap and a gutter in the page', () => {
  const atlas = new SdfLabelAtlas(
    store((id) => noto.get(id) ?? null),
    ['NotoCJK'],
    document,
  );
  const text = 'A A\nA';
  expect(atlas.measure(text, options, 2)).toEqual({ width: 33, height: 54 });
  expect(atlas.bytes).toBe(0);
  const raster = atlas.get(text, options, 1)!;
  expect(raster.width).toBe(33);
  expect(raster.height).toBe(54);
  expect(raster.glyphs.map((g) => g.plane)).toEqual([
    [-8.5, -12.5, 22, 25],
    [9.5, -12.5, 22, 25],
    [0.5, 17.5, 22, 25],
  ]);
  expect(raster.glyphs[0].rangeCss).toBe(8);
  const { page, rect } = raster.glyphs[0];
  expect(atlas.bytes).toBe(1024 ** 2);
  expect(rect).toEqual([1, 1, 22, 25]);
  expect(raster.glyphs.every((g) => g.rect === rect)).toBe(true);
  expect(page.data.slice(2050, 2070)).toEqual(noto.get(65)!.bitmap.slice(0, 20));
  expect(page.data[2049]).toBe(0);
  expect(page.data[2070]).toBe(0);
  expect(atlas.get(text, options, 2)).toBe(raster);
  atlas.dispose();
});

it('positions ffi independently and paints only the admitted R8 glyphs', () => {
  const atlas = new SdfLabelAtlas(
    store((id) => noto.get(id) ?? null),
    ['NotoCJK'],
    document,
  );
  expect(atlas.get(' ', options, 1)).toBeNull();
  const raster = atlas.get('ffi', options, 1)!;
  const [f, nextF, i] = raster.glyphs;
  expect(f.rect).toBe(nextF.rect);
  expect(nextF.plane[0] - f.plane[0]).toBe(6);
  expect(i.rect).not.toBe(f.rect);
  expect(i.rect).toEqual([16, 1, 10, 26]);
  expect(i.page.updates).toEqual([
    { version: 1, rect: [1, 1, 14, 27] },
    { version: 2, rect: [16, 1, 10, 26] },
  ]);
  expect(atlas.diagnostics.glyphCount).toBe(2);
  atlas.dispose();
});

it('keeps supplementary scalars and bracket mirroring in right-to-left text', () => {
  const logical = Array.from('א(😀)ב');
  const values = new Map(logical.map((char, index) => [char.codePointAt(0)!, index + 1]));
  const atlas = new SdfLabelAtlas(
    store((id) => (values.has(id) ? glyph(id, values.get(id)!) : null)),
    ['RTL'],
    document,
  );
  const raster = atlas.get(logical.join(''), options, 1)!;
  expect(
    raster.glyphs.map(({ page, rect: [x, y] }) => page.data[(y + 1) * page.width + x + 1]),
  ).toEqual([5, 2, 3, 4, 1]);
  const rtl = ['𞤀', '𞤁'];
  const [first, second] = rtl.map((char) => char.codePointAt(0)!);
  const markers = new Map([
    [first, 1],
    [second, 2],
    [65, 3],
    [32, 4],
  ]);
  const another = new SdfLabelAtlas(
    store((id) => glyph(id, markers.get(id)!)),
    ['RTL'],
    document,
  );
  const mixed = another.get(rtl.join(' ') + ' A', options, 1)!;
  expect(
    mixed.glyphs.map(({ page, rect: [x, y] }) => page.data[(y + 1) * page.width + x + 1]),
  ).toEqual([3, 4, 2, 4, 1]);
  atlas.dispose();
  another.dispose();
});

it('skips missing and complex text without requesting or packing unsupported glyphs', async () => {
  const source = store((id) => noto.get(id) ?? null);
  const atlas = new SdfLabelAtlas(source, ['NotoCJK'], document);
  for (const text of ['e\u0301', 'سلام', '🧑‍🚀', '🇫🇷', '\ud800', 'a\nb\nc\nd\ne']) {
    await atlas.prepare([{ text, options }], new AbortController().signal);
    expect(atlas.get(text, options, 1)).toBeNull();
  }
  expect(atlas.get('A😀', options, 1)).toBeNull();
  expect(atlas.diagnostics).toMatchObject({
    unsupportedLabels: 6,
    missingLabels: 1,
    glyphCount: 0,
  });
  expect(source.load).not.toHaveBeenCalled();
  expect(atlas.pageCount).toBe(0);
  atlas.dispose();
});

it('re-requests an evicted range in the same layout with a limit on repeated evictions', async () => {
  const fetchGlyph = vi.fn(async (url: string) =>
    url.endsWith('/0-255.pbf')
      ? new Response(new Uint8Array(readFileSync('test/fixtures/glyphs/NotoCJK/0-255.pbf')))
      : new Response(),
  );
  vi.stubGlobal('fetch', fetchGlyph);
  const source = new GlyphStore({ url: 'https://example.test/{fontstack}/{range}.pbf' }, vi.fn());
  const atlas = new SdfLabelAtlas(source, ['NotoCJK'], document);
  const signal = new AbortController().signal;
  const requests = [{ text: 'A', options }];
  async function evictLatin(start: number) {
    for (let i = 0; i < 256; i++) await source.load(['NotoCJK'], start + i * 256, signal);
  }
  try {
    await atlas.prepare(requests, signal);
    expect(atlas.measure('A', options, 1)).not.toBeNull();
    await evictLatin(0x10000);
    expect(atlas.measure('A', options, 1)).toBeNull();
    await atlas.prepare(requests, signal);
    expect(atlas.measure('A', options, 1)).not.toBeNull();

    await evictLatin(0x20000);
    expect(atlas.measure('A', options, 1)).toBeNull();
    await atlas.prepare(requests, signal);
    expect(fetchGlyph.mock.calls.filter(([url]) => url.endsWith('/0-255.pbf'))).toHaveLength(2);
    expect(atlas.measure('A', options, 1)).toBeNull();
  } finally {
    atlas.dispose();
    source.dispose();
    vi.unstubAllGlobals();
  }
});

it('keeps the previous pages intact and reserves an entire label before writing into the bounded atlas', () => {
  const atlas = new SdfLabelAtlas(
    store((id) => glyph(id, id - 0x3400 + 1, 256)),
    ['Large'],
    document,
  );
  const texts = Array.from({ length: 37 }, (_, i) => String.fromCodePoint(0x3400 + i));
  const old = Array.from({ length: 35 }, (_, i) => atlas.get(texts[i], options, 1)!);
  const first = old[0].glyphs[0].page;
  const last = old.at(-1)!.glyphs[0].page;
  const oldVersion = last.version;
  expect(atlas.get(texts[35] + texts[36], options, 1)).toBeNull();
  expect(last.version).toBe(oldVersion);
  expect(atlas.diagnostics.glyphCount).toBe(35);
  expect(atlas.get(texts[35], options, 1)).not.toBeNull();
  expect(atlas.get(texts[36], options, 1)).toBeNull();
  expect(atlas.bytes).toBe(4 * 1024 ** 2);

  atlas.begin();
  const next = atlas.get(texts[36], options, 1)!.glyphs[0].page;
  expect(next).not.toBe(first);
  expect(next.generation).toBeGreaterThan(first.generation);
  expect(first.data[2050]).toBe(1);
  expect(next.data[2050]).toBe(37);
  expect(atlas.pageCount).toBe(4);
  atlas.dispose();
  expect(atlas.bytes).toBe(0);
});
