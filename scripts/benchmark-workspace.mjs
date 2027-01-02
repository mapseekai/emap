import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';

const [before, after = 'dist', port = '4359'] = process.argv.slice(2);
if (!before)
  throw new Error(
    'Usage: node scripts/benchmark-workspace.mjs <baseline-dist> [candidate-dist] [port]',
  );
const roots = new Map([
  ['before', resolve(before)],
  ['after', resolve(after)],
]);
const fixtures = new Map(
  ['comparison', 'rollback', 'elevation-grid', 'inspect', 'benchmark'].map((name) => [
    '/' + name + '.mjs',
    new URL('../test/fixtures/workspace/' + name + '.mjs', import.meta.url),
  ]),
);

async function fingerprint(root) {
  const digest = createHash('sha256');
  for (const name of (await readdir(root)).filter((name) => /\.(?:m?js|wasm)$/.test(name)).sort()) {
    const bytes = await readFile(resolve(root, name));
    digest.update(name + '\0' + bytes.length + '\0').update(bytes);
  }
  return digest.digest('hex');
}

// Only /observed/ gets the luma.gl process counters. Timed production requests are byte-for-byte.
function exposeStats(source) {
  if (!source.includes('GPU Resource Counts')) return source;
  const stats = source.match(/\bstatsManager\s*=\s*([\w$]+);/);
  if (!stats) throw new Error('No luma.gl StatsManager in this build');
  return source + '\n;globalThis.emapBenchStats = ' + stats[1] + ';\n';
}
const cordis = await build({
  stdin: { contents: "export * from 'cordis'", resolveDir: process.cwd() },
  write: false,
  bundle: true,
  minify: true,
  format: 'esm',
  platform: 'browser',
});
const routes = new Map([
  ['/', 'benchmark'],
  ['/rollback', 'rollback'],
  ['/compare', 'comparison'],
]);
const html = (name) => `<!doctype html><meta charset="utf-8"><title>eMAP workspace benchmark</title>
<style>body { margin: 0 } #map { width: 960px; height: 640px; position: relative }</style>
<script type="importmap">{"imports":{"cordis":"/cordis.mjs"}}</script>
<div id="map"></div><pre id="result">Running</pre><script type="module" src="/${name}.mjs"></script>`;

const server = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://127.0.0.1').pathname;
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  response.setHeader('Content-Type', 'text/javascript');
  try {
    if (routes.has(path)) {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(html(routes.get(path)));
    } else if (path === '/artifacts') {
      response.setHeader('Content-Type', 'application/json');
      const builds = {
        cordis: createHash('sha256').update(cordis.outputFiles[0].contents).digest('hex'),
      };
      for (const [side, root] of roots) builds[side] = await fingerprint(root);
      response.end(JSON.stringify(builds));
    } else if (fixtures.has(path)) {
      response.end(await readFile(fixtures.get(path)));
    } else if (path === '/cordis.mjs') {
      response.end(cordis.outputFiles[0].contents);
    } else if (path === '/favicon.ico') {
      response.writeHead(204).end();
    } else {
      const observed = path.startsWith('/observed/');
      const file = /^\/(?:observed\/)?(before|after)\/([\w-][\w.-]*\.(?:mjs|js|wasm))$/.exec(path);
      if (!file) return response.writeHead(404).end();
      if (file[2].endsWith('.wasm')) response.setHeader('Content-Type', 'application/wasm');
      const content = await readFile(resolve(roots.get(file[1]), file[2]));
      response.end(
        observed && file[2].endsWith('.mjs') ? exposeStats(content.toString('utf8')) : content,
      );
    }
  } catch (error) {
    console.error(path, error.message);
    response.writeHead(404).end();
  }
});
server.listen(Number(port), '127.0.0.1', () =>
  console.log(`http://127.0.0.1:${port}/compare?mode=viewer&renderer=canvas2d`),
);
