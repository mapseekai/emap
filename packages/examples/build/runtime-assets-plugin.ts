import { existsSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, posix, relative, resolve } from 'node:path';
import type { Plugin } from 'vite';

interface RuntimeAssetEntry {
  requestPath: string;
  buildPath: string;
  developmentSource: string;
  productionSource: string;
  contentType: string;
}

const workingDirectory = resolve(process.cwd());
const repoRoot = existsSync(resolve(workingDirectory, 'packages/examples/package.json'))
  ? workingDirectory
  : resolve(workingDirectory, '../..');
const examplesRoot = resolve(repoRoot, 'packages/examples');
const sourceRoot = resolve(repoRoot, 'dist');
const examplesBuildRoot = resolve(examplesRoot, 'dist');

function msdfAssets(): RuntimeAssetEntry[] {
  const paths = ['emap-msdf-worker.js', 'emap-geometry-worker.js'];
  if (existsSync(resolve(sourceRoot, 'msdf'))) {
    paths.push(
      ...readdirSync(resolve(sourceRoot, 'msdf'), { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => relative(sourceRoot, resolve(e.parentPath, e.name)).replaceAll('\\', '/')),
    );
  }
  return paths.map((path) => ({
    requestPath: path,
    buildPath: path,
    developmentSource: path,
    productionSource: path,
    contentType: path.endsWith('.wasm')
      ? 'application/wasm'
      : path.endsWith('.woff')
        ? 'font/woff'
        : path.endsWith('.json')
          ? 'application/json'
          : path.endsWith('.txt')
            ? 'text/plain; charset=utf-8'
            : 'application/javascript; charset=utf-8',
  }));
}
const runtimeAssetEntries: readonly RuntimeAssetEntry[] = [
  ...msdfAssets(),
  ...msdfAssets().map((entry) => ({
    ...entry,
    requestPath: 'vendor/' + entry.requestPath,
    buildPath: 'vendor/' + entry.buildPath,
  })),
  {
    requestPath: 'emap-geotiff-worker.js',
    buildPath: 'emap-geotiff-worker.js',
    developmentSource: 'emap-geotiff-worker.js',
    productionSource: 'emap-geotiff-worker.js',
    contentType: 'application/javascript; charset=utf-8',
  },
  {
    requestPath: 'vendor/mapshaper-vendor.js',
    buildPath: 'vendor/mapshaper-vendor.js',
    developmentSource: 'mapshaper-vendor.js',
    productionSource: 'mapshaper-vendor.js',
    contentType: 'application/javascript; charset=utf-8',
  },
  {
    requestPath: 'vendor/emap.js',
    buildPath: 'vendor/emap.js',
    developmentSource: 'emap-dev.js',
    productionSource: 'emap.js',
    contentType: 'application/javascript; charset=utf-8',
  },
  {
    requestPath: 'vendor/emap.css',
    buildPath: 'vendor/emap.css',
    developmentSource: 'emap.css',
    productionSource: 'emap.css',
    contentType: 'text/css; charset=utf-8',
  },
  {
    // Worker sibling: dist/emap-worker.js boots with a relative
    // importScripts('mapshaper-vendor.js'), so the vendor file must also
    // resolve next to the worker URL, not only under vendor/.
    requestPath: 'mapshaper-vendor.js',
    buildPath: 'mapshaper-vendor.js',
    developmentSource: 'mapshaper-vendor.js',
    productionSource: 'mapshaper-vendor.js',
    contentType: 'application/javascript; charset=utf-8',
  },
  {
    requestPath: 'emap-worker.js',
    buildPath: 'emap-worker.js',
    developmentSource: 'emap-worker.js',
    productionSource: 'emap-worker.js',
    contentType: 'application/javascript; charset=utf-8',
  },
  {
    requestPath: 'emap-geopackage-worker.js',
    buildPath: 'emap-geopackage-worker.js',
    developmentSource: 'emap-geopackage-worker.js',
    productionSource: 'emap-geopackage-worker.js',
    contentType: 'application/javascript; charset=utf-8',
  },
  {
    requestPath: 'sql-wasm.wasm',
    buildPath: 'sql-wasm.wasm',
    developmentSource: 'sql-wasm.wasm',
    productionSource: 'sql-wasm.wasm',
    contentType: 'application/wasm',
  },
] as const;

function assertInside(root: string, candidate: string, label: string): string {
  const pathFromRoot = relative(root, candidate);
  if (!pathFromRoot || pathFromRoot.startsWith('..') || isAbsolute(pathFromRoot)) {
    throw new Error(`${label} must stay inside ${root}: ${candidate}`);
  }
  return candidate;
}

function sourcePath(fileName: string): string {
  return assertInside(sourceRoot, resolve(sourceRoot, fileName), 'Runtime asset source');
}

function publicRequestPath(base: string, requestPath: string): string {
  const normalizedBase = base.endsWith('/') ? base : `${base}/`;
  return `${normalizedBase}${requestPath}`;
}

export function runtimeAssetsPlugin(): Plugin {
  let outputRoot = examplesBuildRoot;
  let assetsDir = 'assets';

  return {
    name: 'emap-example-runtime-assets',
    config() {
      // Keep the worker's relative URL in MapLibre's dependency directory during development.
      return { optimizeDeps: { exclude: ['maplibre-gl'] } };
    },
    configResolved(config) {
      outputRoot = resolve(config.root, config.build.outDir);
      assetsDir = config.build.assetsDir;
      for (const asset of runtimeAssetEntries) {
        assertInside(
          examplesBuildRoot,
          resolve(outputRoot, asset.buildPath),
          'Runtime asset build target',
        );
      }
    },
    configureServer(server) {
      const requestToAsset = new Map(
        runtimeAssetEntries.map((asset) => [
          publicRequestPath(server.config.base, asset.requestPath),
          asset,
        ]),
      );

      server.middlewares.use((request, response, next) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          next();
          return;
        }

        const pathname = new URL(request.url ?? '/', 'http://vite.local').pathname;
        const asset = requestToAsset.get(pathname);
        if (!asset) {
          next();
          return;
        }

        const filePath = sourcePath(asset.developmentSource);
        void readFile(filePath)
          .then((source) => {
            response.statusCode = 200;
            response.setHeader('Content-Type', asset.contentType);
            response.setHeader('Content-Length', source.byteLength);
            response.end(request.method === 'HEAD' ? undefined : source);
          })
          .catch(next);
      });
    },
    async generateBundle() {
      const require = createRequire(import.meta.url);
      const assets = runtimeAssetEntries.map(({ buildPath, productionSource }) => ({
        fileName: buildPath,
        source: sourcePath(productionSource),
      }));
      for (const name of ['maplibre-gl-worker.mjs', 'maplibre-gl-shared.mjs']) {
        assets.push({
          fileName: posix.join(assetsDir, name),
          source: require.resolve('maplibre-gl/dist/' + name),
        });
      }
      for (const { fileName, source } of assets) {
        assertInside(
          examplesBuildRoot,
          resolve(outputRoot, fileName),
          'Runtime asset build target',
        );
        this.emitFile({
          type: 'asset',
          fileName,
          source: await readFile(source),
        });
      }
    },
  };
}
