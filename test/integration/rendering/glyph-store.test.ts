import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { GlyphStore } from '../../../src/integrations/glyphs/glyph-store';

interface ReferenceGlyph {
  readonly id: number;
  readonly bitmap: { readonly data: Uint8Array };
  readonly metrics: {
    readonly width: number;
    readonly height: number;
    readonly left: number;
    readonly top: number;
    readonly advance: number;
  };
}

const ranges = ['0-255', '19968-20223', '27904-28159'];

it('fetches a mixed-script label once per real range and matches MapLibre glyphs', async () => {
  const fixtures = new Map(
    await Promise.all(
      ranges.map(async (range) => {
        const file = new URL(`../../fixtures/glyphs/NotoCJK/${range}.pbf`, import.meta.url);
        return [range, await readFile(file)] as const;
      }),
    ),
  );
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? '');
    const path = (request.url ?? '').split('?')[0];
    const range = path
      .split('/')
      .at(-1)
      ?.replace(/\.pbf$/, '');
    const fixture = range && fixtures.get(range);
    if (fixture && request.headers['x-test-glyphs'] === '1') {
      response.setHeader('Content-Type', 'application/x-protobuf');
      response.end(fixture);
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback address');
  const report = vi.fn();
  const glyphs = new GlyphStore(
    {
      url: `http://127.0.0.1:${address.port}/fonts/{fontstack}/{range}.pbf?version=pinned`,
      transformRequest: async (url) => ({ url, headers: { 'x-test-glyphs': '1' } }),
    },
    report,
  );
  try {
    const fontStack = ['NotoCJK Alias', 'Fallback, Alternate'];
    const codes = Array.from('上海 A1', (character) => character.codePointAt(0) ?? 0);
    await Promise.all(
      codes.map((code) => glyphs.load(fontStack, code, new AbortController().signal)),
    );
    expect(requests.sort()).toEqual(
      ranges.map(
        (range) => `/fonts/NotoCJK%20Alias,Fallback%2C%20Alternate/${range}.pbf?version=pinned`,
      ),
    );
    expect(report).not.toHaveBeenCalled();
    for (const code of codes) expect(glyphs.get(fontStack, code)?.id).toBe(code);

    expect(glyphs.get(fontStack, 65)).toMatchObject({
      width: 14,
      height: 17,
      top: -11,
      advance: 13,
    });
    expect(glyphs.get(fontStack, 65)?.bitmap).toHaveLength(460);
    expect(glyphs.get(fontStack, 32)).toMatchObject({ width: 0, height: 0, advance: 5 });
    expect(glyphs.get(fontStack, 32)?.bitmap).toHaveLength(0);

    const parser = new URL('../src/style/parse_glyph_pbf.ts', import.meta.resolve('maplibre-gl'));
    const { parseGlyphPbf }: { parseGlyphPbf(bytes: Uint8Array): ReferenceGlyph[] } = await import(
      parser.href
    );
    for (const [range, bytes] of fixtures) {
      const [start, end] = range.split('-').map(Number);
      const reference = new Map(
        parseGlyphPbf(new Uint8Array(bytes)).map((glyph) => [glyph.id, glyph]),
      );
      for (let id = start; id <= end; id++) {
        const expected = reference.get(id);
        const actual = glyphs.get(fontStack, id);
        if (expected) {
          const { bitmap, metrics } = expected;
          const pixels = metrics.width && metrics.height ? bitmap.data : new Uint8Array();
          expect(actual).toEqual({ id, ...metrics, bitmap: pixels });
        } else {
          expect(actual).toBeNull();
        }
      }
    }
    await Promise.all(
      codes.map((code) => glyphs.load(fontStack, code, new AbortController().signal)),
    );
    expect(requests).toHaveLength(3);
  } finally {
    glyphs.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
});
