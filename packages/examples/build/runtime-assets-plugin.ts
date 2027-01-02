import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, posix, relative, resolve } from 'node:path';
import type { Plugin } from 'vite';

const workingDirectory = resolve(process.cwd());
const repoRoot = existsSync(resolve(workingDirectory, 'packages/examples/package.json'))
  ? workingDirectory
  : resolve(workingDirectory, '../..');
const examplesRoot = resolve(repoRoot, 'packages/examples');
const sourceRoot = resolve(repoRoot, 'dist');
const examplesBuildRoot = resolve(examplesRoot, 'dist');

const mapLibreModules = ['maplibre-gl-worker.mjs', 'maplibre-gl-shared.mjs'];

const runtimeAssetEntries = [
  ...[
    'emap.js',
    'mapshaper-vendor.js',
    'emap-worker.js',
    'emap-geometry-worker.js',
    'emap-geotiff-worker.js',
    'emap-geopackage-worker.js',
    ...mapLibreModules,
  ].map((fileName) => ({ fileName, contentType: 'application/javascript; charset=utf-8' })),
  { fileName: 'maplibre-gl-LICENSE.txt', contentType: 'text/plain; charset=utf-8' },
  { fileName: 'emap.css', contentType: 'text/css; charset=utf-8' },
  { fileName: 'sql-wasm.wasm', contentType: 'application/wasm' },
];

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

function localSource(fileName: string) {
  const built = sourcePath(fileName);
  if (fileName !== 'emap.js') return built;
  const watched = sourcePath('emap-dev.js');
  const modified = (path: string) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  return modified(watched) > modified(built) ? watched : built;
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
          resolve(outputRoot, asset.fileName),
          'Runtime asset build target',
        );
      }
    },
    configureServer(server) {
      const requestToAsset = new Map(
        runtimeAssetEntries.map((asset) => [
          publicRequestPath(server.config.base, asset.fileName),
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

        void readFile(localSource(asset.fileName))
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
      const assets = runtimeAssetEntries.map(({ fileName }) => ({
        fileName,
        source: sourcePath(fileName),
      }));
      for (const name of mapLibreModules) {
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
