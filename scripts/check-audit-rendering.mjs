import { build } from 'esbuild';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = resolve(root, 'dist');
await readFile(resolve(dist, 'emap-viewer.mjs'));
const fixture = resolve(root, 'test/browser/fixtures/canvas-audit.mjs');
const cordis = await build({
  stdin: { contents: "export * from 'cordis'", resolveDir: root },
  write: false,
  bundle: true,
  format: 'esm',
  platform: 'browser',
});
const server = createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (/^\/glyphs\/NotoCJK\/(?:0-255|19968-20223|27904-28159)\.pbf$/.test(pathname)) {
      const bytes = await readFile(resolve(root, 'test/fixtures', pathname.slice(1)));
      res.writeHead(200, {
        'content-type': 'application/x-protobuf',
        'access-control-allow-origin': '*',
      });
      res.end(bytes);
      return;
    }
    if (pathname === '/cordis.mjs') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end(cordis.outputFiles[0].contents);
      return;
    }
    if (pathname === '/audit.mjs') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end(await readFile(fixture));
      return;
    }
    if (pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        '<!doctype html><html><script type="importmap">{"imports":{"cordis":"/cordis.mjs"}}</script><body></body></html>',
      );
      return;
    }
    if (!pathname.startsWith('/dist/')) {
      res.writeHead(404);
      res.end();
      return;
    }
    const file = resolve(dist, decodeURIComponent(pathname.slice('/dist/'.length)));
    const rel = relative(dist, file);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      res.writeHead(403);
      res.end();
      return;
    }
    const content = await readFile(file);
    res.writeHead(200, {
      'content-type': file.endsWith('.wasm')
        ? 'application/wasm'
        : file.endsWith('.css')
          ? 'text/css'
          : 'text/javascript',
    });
    res.end(content);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
const serving = process.argv.indexOf('--serve');
const port = serving < 0 ? 0 : Number(process.argv[serving + 1] ?? 0);
await new Promise((accept, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', accept);
});
const origin = 'http://127.0.0.1:' + server.address().port;
if (serving >= 0) console.log(origin);
else
  try {
    const { chromium, firefox, webkit } = await import('@playwright/test');
    const engines = { chrome: chromium, chromium, firefox, webkit };
    const names = process.argv.includes('--all-browsers')
      ? ['chrome', 'firefox', 'webkit']
      : (process.env.EMAP_AUDIT_BROWSERS ?? 'chrome').split(',').map((value) => value.trim());
    for (const name of names) {
      if (!Object.hasOwn(engines, name)) throw new Error('Unknown browser: ' + name);
      const browser = await engines[name].launch(name === 'chrome' ? { channel: 'chrome' } : {});
      try {
        const cases = process.argv.includes('--points')
          ? [
              { width: 1920, height: 1080, dpr: 1, count: 1_000_000 },
              { width: 3840, height: 2160, dpr: 1, count: 1_000_000 },
              { width: 1920, height: 1080, dpr: 1, count: 100_000 },
              { width: 1920, height: 1080, dpr: 2, count: 100_000 },
            ]
          : [{ width: 640, height: 480, dpr: 1, count: 0 }];
        let reference;
        for (const sample of cases) {
          const { width, height, dpr, count } = sample;
          const page = await browser.newPage({
            viewport: { width, height },
            deviceScaleFactor: dpr,
          });
          try {
            await page.goto(origin);
            const result = await page.evaluate(async (input) => {
              const audit = await import('/audit.mjs');
              return input.count ? audit.auditPoints(input) : { checks: await audit.auditFills() };
            }, sample);
            if (count === 100000 && dpr === 1) reference = result;
            if (dpr === 2)
              result.checks.push({
                name: 'same CSS density at both pixel ratios',
                passed: result.first === reference.first && result.adjacent === reference.adjacent,
              });
            console.log(
              JSON.stringify(
                { browser: name, version: browser.version(), ...sample, ...result },
                null,
                2,
              ),
            );
            if (result.checks.some((check) => !check.passed)) process.exitCode = 1;
          } finally {
            await page.close();
          }
        }
      } finally {
        await browser.close();
      }
    }
  } finally {
    await new Promise((accept) => server.close(accept));
  }
