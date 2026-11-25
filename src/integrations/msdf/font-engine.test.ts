import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { MsdfFontEngine } from './font-engine';
const signal = () => new AbortController().signal;
afterEach(() => vi.unstubAllGlobals());
async function engine() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => new Response(await readFile(fileURLToPath(url)))),
  );
  return MsdfFontEngine.create(pathToFileURL(resolve('dist/msdf') + '/').href);
}
const FIXTURE_BASE = 'https://sdk.test/msdf/';
const FALLBACK_ASSET = { url: 'fonts/latin.woff', ranges: [[0, 0xff]] };
const VALID_MANIFEST = {
  'sans-serif:400': [FALLBACK_ASSET],
  'sans-serif:700': [FALLBACK_ASSET],
};

function manifestFixture(manifest: string) {
  return async (url: string): Promise<ArrayBuffer> => {
    const file = new URL(url).pathname;
    if (file === '/msdf/fonts.json') return new TextEncoder().encode(manifest).buffer;
    if (file === '/msdf/hb.wasm')
      return new Uint8Array(await readFile('node_modules/harfbuzzjs/hb.wasm')).buffer;
    if (file === '/msdf/fonts/latin.woff')
      return new Uint8Array(
        await readFile(
          'node_modules/@fontsource/noto-sans-sc/files/noto-sans-sc-latin-400-normal.woff',
        ),
      ).buffer;
    throw new Error('Unexpected MSDF fixture request');
  };
}

describe('MSDF font manifest', () => {
  it.each([
    ['malformed JSON', '{'],
    ['missing normal fallback', JSON.stringify({ 'sans-serif:700': [FALLBACK_ASSET] })],
    ['missing bold fallback', JSON.stringify({ 'sans-serif:400': [FALLBACK_ASSET] })],
    [
      'missing Latin fallback',
      JSON.stringify({
        ...VALID_MANIFEST,
        'sans-serif:700': [{ ...FALLBACK_ASSET, ranges: [[200, 300]] }],
      }),
    ],
    [
      'reversed range',
      JSON.stringify({
        ...VALID_MANIFEST,
        'serif:400': [{ ...FALLBACK_ASSET, ranges: [[100, 50]] }],
      }),
    ],
    [
      'out of bounds range',
      JSON.stringify({
        ...VALID_MANIFEST,
        'serif:400': [{ ...FALLBACK_ASSET, ranges: [[0, 0x110000]] }],
      }),
    ],
    [
      'invalid URL',
      JSON.stringify({
        ...VALID_MANIFEST,
        'monospace:700': [{ ...FALLBACK_ASSET, url: 'https://' }],
      }),
    ],
  ])('reports %s at initialization', async (_name, manifest) => {
    const error = await MsdfFontEngine.create(FIXTURE_BASE, manifestFixture(manifest)).then(
      (engine) => {
        engine.dispose();
        return undefined;
      },
      (error: unknown) => error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty(
      'message',
      expect.stringMatching(/Invalid MSDF font manifest.*fonts\.json/),
    );
  });

  it('reports the original load error and retries with a valid manifest', async () => {
    const loadError = new Error('Asset server unavailable');
    const fixture = manifestFixture(JSON.stringify(VALID_MANIFEST));
    let fail = true;
    const read = async (url: string) => {
      if (fail && url.endsWith('/fonts.json')) throw loadError;
      return fixture(url);
    };
    await expect(MsdfFontEngine.create(FIXTURE_BASE, read)).rejects.toMatchObject({
      message: expect.stringMatching(/MSDF font manifest.*fonts\.json/),
      cause: loadError,
    });
    fail = false;
    const engine = await MsdfFontEngine.create(FIXTURE_BASE, read);
    try {
      const shaped = await engine.shape(
        { key: 'fallback', text: 'A', font: { family: 'serif', weight: 700 } },
        signal(),
      );
      expect(shaped.missing).toBe(0);
      expect(shaped.glyphs).toMatchObject([{ font: FIXTURE_BASE + FALLBACK_ASSET.url }]);
    } finally {
      engine.dispose();
    }
  });
});

describe('MSDF shaping and outline identity', () => {
  it('shapes Chinese/Latin with metrics independent of paint/size and owns font memory', async () => {
    const e = await engine();
    try {
      const request = {
        key: 'a',
        text: '北京 AV\n上海',
        font: { family: 'sans-serif', weight: 400 },
      };
      const a = await e.shape(request, signal()),
        b = await e.shape({ ...request, key: 'b' }, signal());
      expect(a.glyphs.length).toBe(6);
      expect(a.missing).toBe(0);
      expect(a.glyphs).toEqual(b.glyphs);
      const mono = await e.shape(
        { key: 'mono', text: '京AA', font: { family: 'monospace', weight: 400 } },
        signal(),
      );
      expect(mono.glyphs.slice(-2).every((g) => g.font.includes('noto-sans-mono-'))).toBe(true);
      expect(a.bottom).toBeGreaterThan(1);
      expect(
        vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('msdfgen.wasm')),
      ).toBe(false);
      const g = a.glyphs[0],
        bitmap = await e.glyph({ font: g.font, id: g.id, key: 'g', range: 32 }, signal());
      expect(
        vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('msdfgen.wasm')),
      ).toHaveLength(1);
      expect(bitmap.path.length).toBeGreaterThan(20);
      expect(bitmap.data.length).toBe(bitmap.width * bitmap.height * 4);
      expect(e.stats.fontBytes).toBeGreaterThan(0);
      expect(e.stats.fontBytes).toBeLessThan(32 * 1024 ** 2);
    } finally {
      e.dispose();
    }
    expect(e.stats.fontBytes).toBe(0);
    expect(e.stats.fonts).toBe(0);
  });
  it('retains HarfBuzz substitutions rather than assuming one glyph per codepoint', async () => {
    const e = await engine();
    try {
      const font = { family: 'sans-serif', weight: 400 };
      const nfc = await e.shape({ key: 'nfc', text: 'é', font }, signal());
      const nfd = await e.shape({ key: 'nfd', text: 'e\u0301', font }, signal());
      const ligature = await e.shape({ key: 'ffi', text: 'ffi', font }, signal());
      expect(nfc.missing + nfd.missing + ligature.missing).toBe(0);
      expect(nfd.glyphs.length).toBe(1);
      expect(nfc.right).toBeCloseTo(nfd.right, 3);
      expect(ligature.glyphs.length).toBeLessThan(3);
      expect(ligature.glyphs.every((g) => g.id > 0)).toBe(true);
    } finally {
      e.dispose();
    }
  });
});
