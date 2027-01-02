import { build } from 'esbuild';
import { basename, resolve } from 'node:path';

export async function browserCordis() {
  const { outputFiles } = await build({
    stdin: { contents: "export * from 'cordis'", resolveDir: process.cwd() },
    write: false,
    bundle: true,
    platform: 'browser',
    format: 'esm',
  });
  return outputFiles[0].contents;
}

// The published ESM chunks leave Cordis to the host. Resolve it before the first module runs.
export function withCordis(html) {
  return html.replace(/<head\b[^>]*>/i, '$&<script type="importmap">{"imports":{"cordis":"/cordis.mjs"}}</script>');
}

export async function serveGeoTIFF(page) {
  await page.route('**/cordis.mjs', async route =>
    route.fulfill({ body: Buffer.from(await browserCordis()), contentType: 'text/javascript' }),
  );
  await page.route(/\/luma-benchmark\/\?parameters=open$/, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: withCordis(await response.text()) });
  });
  await page.route(/\/(?:emap[^/]*|mapshaper-vendor)\.mjs$/, route =>
    route.fulfill({
      path: resolve('dist', basename(new URL(route.request().url()).pathname)),
      contentType: 'text/javascript',
    }),
  );
}
