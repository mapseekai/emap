import { fileURLToPath } from 'node:url';

const FIXTURE_PATH = '/__emap_glyph_fixtures__/{fontstack}/{range}.pbf';
const TEST_STACK = 'NotoCJK';
const EXAMPLE_STACK = 'Noto Sans Regular';
const RANGES = new Set(['0-255', '19968-20223', '27904-28159']);

/** Options for a native map using same-origin, test-owned glyph routes. */
export function glyphFixtureOptions(page) {
  return {
    glyphs: new URL(page.url()).origin + FIXTURE_PATH,
    defaultFontStack: [TEST_STACK],
  };
}

/** Serves pinned NotoCJK PBFs for native maps and the example's font alias. */
export async function installGlyphFixtures(page, beforeResponse) {
  const requests = [];
  await page.route(
    /(?:\/__emap_glyph_fixtures__\/|^https:\/\/tiles\.openfreemap\.org\/fonts\/)[^/?]+\/[0-9]+-[0-9]+\.pbf(?:\?.*)?$/,
    async (route) => {
      const segments = new URL(route.request().url()).pathname.split('/');
      const fontstack = decodeURIComponent(segments.at(-2));
      const range = segments.at(-1).slice(0, -4);
      const available = (fontstack === TEST_STACK || fontstack === EXAMPLE_STACK) && RANGES.has(range);
      const status = available ? 200 : 404;
      const request = {fontstack, range, status};
      requests.push(request);
      await beforeResponse?.(request);
      await route.fulfill({
        status,
        headers: {'access-control-allow-origin': '*', 'cache-control': 'no-store'},
        contentType: 'application/x-protobuf',
        ...(available
          ? {path: fileURLToPath(new URL('../../fixtures/glyphs/NotoCJK/' + range + '.pbf', import.meta.url))}
          : {body: 'Glyph range unavailable'}),
      });
    },
  );
  return requests;
}
