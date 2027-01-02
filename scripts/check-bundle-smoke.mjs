import { readFile, readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { browserRuntimeImports } from './browser-runtime-imports.mjs';

const root = process.cwd();
const requiredBundles = [
  'dist/emap.mjs',
  'dist/emap.js',
  'dist/maplibre-gl-worker.mjs',
  'dist/maplibre-gl-shared.mjs',
  'dist/maplibre-gl-LICENSE.txt',
  'dist/emap-worker.js',
  'dist/emap-geometry-worker.js',
  'dist/emap-arrow.mjs',
  'dist/emap-arrow.js',
  'dist/emap-duckdb.mjs',
  'dist/mapshaper-vendor.mjs',
  'dist/mapshaper-vendor.js',
  'dist/emap.css',
  'dist/index.d.ts',
];

const browserJavaScript = (await readdir(resolve(root, 'dist'))).filter(path => /\.(?:m?js)$/.test(path)).map(path => `dist/${path}`);
const forbiddenRequires = /^(?:assert|buffer|child_process|crypto|fs|http|https|os|path|stream|url|util|worker_threads)(?:\/|$)/;

for (const relativePath of browserJavaScript) {
  const source = await readFile(resolve(root, relativePath), 'utf8');
  if (source.includes(root.replaceAll('\\', '/') + '/')) {
    throw new Error(`Bundle smoke check failed: ${relativePath} contains the build machine's path`);
  }
  for (const { kind, specifier } of browserRuntimeImports(source, relativePath)) {
    if (specifier.startsWith('node:') || (kind === 'require' && forbiddenRequires.test(specifier))) {
      throw new Error(
        `Bundle smoke check failed: ${relativePath} contains a Node-only runtime import of ${specifier}`,
      );
    }
  }
}

const packageJson = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
const exportTargets = new Set();

function collectExportTargets(value) {
  if (typeof value === 'string') {
    if (value.startsWith('./dist/')) exportTargets.add(value.slice(2));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const nested of Object.values(value)) collectExportTargets(nested);
}

collectExportTargets(packageJson.exports);
for (const relativePath of new Set([...requiredBundles, ...exportTargets])) {
  const file = await stat(resolve(root, relativePath));
  if (!file.isFile() || file.size === 0) {
    throw new Error(`Bundle smoke check failed: ${relativePath} must be a non-empty file`);
  }
  if (relativePath.endsWith('.wasm') && !WebAssembly.validate(await readFile(resolve(root, relativePath)))) {
    throw new Error(`Bundle smoke check failed: ${relativePath} is not a valid WebAssembly module`);
  }
}

// Link the published ESM entries as a browser bundler would, including their
// shared chunks and optional integration peers installed in this checkout.
const esmEntries = [...exportTargets].filter((file) => file.endsWith('.mjs'));
await build({
  entryPoints: esmEntries,
  outdir: resolve(root, 'dist/.bundle-smoke'),
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
});

console.log(
  `Bundle smoke check passed: ${requiredBundles.length} required files and ${exportTargets.size} package export targets verified; ${esmEntries.length} browser ESM entries linked.`,
);
