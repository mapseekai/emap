import { presetBoundaries } from './scripts/preset-boundaries.mjs';
import { lazyLzwDecoder } from './scripts/lazy-lzw-decoder.mjs';
import { nodeResolve } from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import nodePolyfills from 'rollup-plugin-polyfill-node';
import terser from '@rollup/plugin-terser';
import alias from '@rollup/plugin-alias';
import json from '@rollup/plugin-json';
import postcss from 'rollup-plugin-postcss';
import { copyFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { transform } from 'esbuild';

function copyBrowserAssets() {
  return {
    name: 'copy-browser-assets',
    writeBundle() {
      copyFileSync('node_modules/bidi-js/LICENSE.txt', 'dist/bidi-LICENSE.txt');
      copyFileSync('node_modules/pbf/LICENSE', 'dist/pbf-LICENSE.txt');
      copyFileSync('node_modules/maplibre-gl/LICENSE.txt', 'dist/maplibre-gl-LICENSE.txt');
      copyFileSync(
        'node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs',
        'dist/maplibre-gl-worker.mjs',
      );
      copyFileSync('src/ui/map-controls/styles.css', 'dist/emap.css');
      copyFileSync('src/shared/types/style.css.d.ts', 'dist/style.css.d.ts');
    },
  };
}

function copyGeoPackageWasm() {
  return {
    name: 'copy-geopackage-wasm',
    writeBundle() {
      copyFileSync('node_modules/@ngageoint/geopackage/dist/sql-wasm.wasm', 'dist/sql-wasm.wasm');
    },
  };
}

// Mapshaper's browser loader normally uses window.modules. Bind the shipped
// dependencies inside the vendor bundle, including when it runs in a Worker.
function bindMapshaperModules() {
  const registry = resolve('src/integrations/mapshaper/browser-shim.ts');
  return {
    name: 'bind-mapshaper-modules',
    transform(code, id) {
      if (!id.replaceAll('\\', '/').endsWith('/node_modules/mapshaper/mapshaper.js')) return null;
      const loader = /var f;\s+if \(typeof require == 'function'\) \{[\s\S]*?var require\$1 = f;/;
      const browser =
        "return typeof window !== 'undefined' && typeof window.document !== 'undefined';";
      if (
        !loader.exec(code)?.[0].includes('return window.modules[name]') ||
        code.split(browser).length !== 2
      ) {
        this.error('Mapshaper module loader changed. Review the browser bindings.');
      }
      return {
        code: code
          .replace(
            loader,
            () => `var require$1 = require(${JSON.stringify(registry)}).getMapshaperModule;`,
          )
          .replace(browser, 'return true;'),
        map: null,
      };
    },
  };
}

// mproj@0.1.x ships ESM/CJS bundles, but its init-file fallback still embeds
// Node-only require("fs") / require("path") calls for loading nad/epsg files.
// emap browser bundles are self-contained; CRS library definitions must be
// preloaded into mproj's libcache instead of read from disk at runtime.
function browserMproj() {
  const readLibPattern =
    /function mproj_read_lib_anycase\(libFile\) \{[\s\S]*?return contents;\n\}/;
  const replacement = [
    'function mproj_read_lib_anycase(libFile) {',
    "  fatal('unable to read from \\'init\\' file named ' + libFile);",
    '}',
  ].join('\n');

  return {
    name: 'browser-mproj',
    transform(code, id) {
      const normalizedId = id.replaceAll('\\', '/');
      if (
        !normalizedId.endsWith('/node_modules/mproj/dist/mproj.js') &&
        !normalizedId.endsWith('/node_modules/mproj/dist/mproj.mjs')
      )
        return null;
      const patched = code.replace(readLibPattern, replacement);
      if (patched === code) {
        this.error('Unable to patch mproj init-file fallback');
      }
      // Both the Mapshaper CJS build and the SDK ESM build inline GeographicLib 1.48.
      const start = patched.indexOf('var GeographicLib = {};');
      const end = patched.indexOf('function pj_qsfn(', start);
      if (start < 0 || end < 0 || !patched.slice(start, end).includes('version_string = "1.48"')) {
        this.error('Review the embedded mproj geodesic implementation before upgrading');
      }
      return {
        code:
          "import GeographicLib from 'geographiclib-geodesic';\n" +
          patched.slice(0, start) +
          patched.slice(end),
        map: null,
      };
    },
  };
}

const isProduction = process.env.BUILD === 'production';
const shouldWriteSourcemap = !isProduction;
const browserSyntaxTarget = 'es2022';
const mainOutput = isProduction ? 'dist/emap.js' : 'dist/emap-dev.js';
const workerOutput = 'dist/emap-worker.js';
const vendorOutput = 'dist/mapshaper-vendor.js';
const mapshaperGlobal = {
  mapshaper: 'mapshaper',
};

function warningIncludesPath(warning, pathPart) {
  return (
    warning.message?.includes(pathPart) ||
    warning.ids?.some((id) => id.replaceAll('\\', '/').includes(pathPart))
  );
}

function quietKnownCircularWarnings(warning, warn) {
  if (
    warning.code === 'EMPTY_BUNDLE' &&
    warning.names?.length === 1 &&
    warning.names[0] === 'emap-contracts'
  )
    return;

  if (
    warning.code === 'CIRCULAR_DEPENDENCY' &&
    (warningIncludesPath(warning, 'polyfill-node._stream_') ||
      warningIncludesPath(warning, '/node_modules/apache-arrow/'))
  ) {
    return;
  }
  warn(warning);
}

function esbuildTypeScript() {
  const tsFilePattern = /\.[cm]?tsx?$/;

  return {
    name: 'esbuild-typescript',
    async transform(code, id) {
      const normalizedId = id.replaceAll('\\', '/');
      if (!tsFilePattern.test(normalizedId) || normalizedId.includes('/node_modules/')) {
        return null;
      }

      const result = await transform(code, {
        loader: normalizedId.endsWith('x') ? 'tsx' : 'ts',
        format: 'esm',
        target: browserSyntaxTarget,
        sourcemap: shouldWriteSourcemap,
        sourcefile: id,
        tsconfigRaw: {
          compilerOptions: {
            useDefineForClassFields: true,
          },
        },
      });

      for (const warning of result.warnings) {
        this.warn(warning.text);
      }

      return {
        code: result.code,
        map: result.map ? JSON.parse(result.map) : null,
      };
    },
  };
}

// All application formats load the same vendor bindings.
function useExternalVendor() {
  return {
    name: 'external-mapshaper-vendor',
    resolveId(source, importer) {
      if (
        source !== '../vendor-esm' ||
        !importer?.replaceAll('\\', '/').includes('/src/integrations/mapshaper/')
      )
        return;
      return { id: 'mapshaper', external: true };
    },
  };
}

// A table and its IPC writer must come from one Apache Arrow instance. Keep
// the ESM peer optional for hosts that never open the Arrow codecs.
function optionalArrowPeer() {
  const peer = '\0emap-arrow-peer';
  return {
    name: 'optional-arrow-peer',
    resolveId(id, importer) {
      if (id !== 'apache-arrow') return null;
      return importer === peer ? { id, external: true } : peer;
    },
    load(id) {
      if (id !== peer) return null;
      return {
        syntheticNamedExports: true,
        code: `
          const arrow = await import('apache-arrow').catch(cause => {
            throw new Error('Install apache-arrow before opening Arrow data', { cause });
          });
          if (typeof arrow.Table !== 'function') throw new Error('Missing apache-arrow peer');
          export default arrow;
        `,
      };
    },
  };
}

// Keep runtime and workspace small. Let Rollup share view and edit code with individual plugins.
function presetChunks() {
  let groups;
  return (id, { getModuleInfo }) => {
    if (!groups) {
      groups = new Map();
      const collect = (moduleId, group) => {
        const info = getModuleInfo(moduleId);
        if (
          !info ||
          info.isExternal ||
          groups.has(moduleId) ||
          moduleId.endsWith('/promise-with-resolvers.ts')
        )
          return;
        if (moduleId.startsWith('\0commonjsHelpers')) {
          groups.set(moduleId, 'interop');
          return;
        }
        groups.set(moduleId, group);
        for (const dependency of info.importedIds) collect(dependency, group);
      };
      collect(resolve('src/runtime/sdk/runtime.ts'), 'runtime');
      collect(resolve('src/runtime/presets/headless.ts'), 'workspace');
    }
    return groups.get(id);
  };
}

function commonPlugins() {
  return [
    nodeResolve({
      browser: true,
      preferBuiltins: false,
      extensions: ['.mjs', '.js', '.json', '.node', '.ts'],
    }),
    commonjs({
      ignoreDynamicRequires: true,
    }),
    json(),
    nodePolyfills({ baseDir: resolve('.') }),
    browserMproj(),
    esbuildTypeScript(),
    isProduction && terser(),
  ];
}

function mapshaperVendorPlugins() {
  const require = createRequire(import.meta.url);
  const fromMapshaper = createRequire(require.resolve('mapshaper'));
  return [
    bindMapshaperModules(),
    alias({
      entries: [
        {
          find: '../../shared/types/iconv-shim',
          replacement: fromMapshaper.resolve('iconv-lite'),
        },
      ],
    }),
    ...commonPlugins(),
  ];
}

export default [
  {
    input: 'src/engine/rendering/luma/geometry-worker-entry.ts',
    onwarn: quietKnownCircularWarnings,
    output: {
      file: 'dist/emap-geometry-worker.js',
      format: 'iife',
      inlineDynamicImports: true,
      sourcemap: shouldWriteSourcemap,
    },
    plugins: commonPlugins(),
  },
  {
    input: 'src/integrations/geotiff/worker-entry.ts',
    onwarn: quietKnownCircularWarnings,
    output: {
      file: 'dist/emap-geotiff-worker.js',
      format: 'iife',
      inlineDynamicImports: true,
      sourcemap: shouldWriteSourcemap,
    },
    plugins: [lazyLzwDecoder(), ...commonPlugins()],
  },
  {
    input: 'src/integrations/mapshaper/vendor.ts',
    onwarn: quietKnownCircularWarnings,
    output: {
      file: vendorOutput,
      format: 'iife',
      sourcemap: shouldWriteSourcemap,
    },
    plugins: mapshaperVendorPlugins(),
  },
  {
    input: 'src/integrations/mapshaper/vendor-esm.ts',
    external: ['maplibre-gl'],
    onwarn: quietKnownCircularWarnings,
    output: {
      file: 'dist/mapshaper-vendor.mjs',
      format: 'es',
      sourcemap: shouldWriteSourcemap,
    },
    plugins: mapshaperVendorPlugins(),
  },
  {
    input: 'src/browser.ts',
    external: ['mapshaper', 'parquet-wasm'],
    onwarn: quietKnownCircularWarnings,
    output: {
      file: mainOutput,
      format: 'iife',
      name: 'emap',
      sourcemap: shouldWriteSourcemap,
      inlineDynamicImports: true,
      globals: mapshaperGlobal,
    },
    plugins: [
      useExternalVendor(),
      lazyLzwDecoder(),
      ...commonPlugins(),
      postcss({ inject: true, minimize: isProduction }),
      copyBrowserAssets(),
    ],
  },
  // Browser ESM bundle for Vite/Webpack/Bun consumers. mapshaper is EXTERNAL
  // here and rewritten to the sibling ESM vendor — it must NOT go through
  // @rollup/plugin-commonjs (that path produced the Friction #8 fragility:
  // dead require("adm-zip") and a runtime-throwing iconv-lite helper).
  {
    input: {
      emap: 'src/index.ts',
      'emap-runtime': 'src/runtime/sdk/runtime.ts',
      'emap-controls': 'src/ui/map-controls/index.ts',
      'emap-data': 'src/runtime/plugins/data/io.ts',
      'emap-display': 'src/runtime/plugins/display/index.ts',
      'emap-collaboration': 'src/runtime/plugins/collaboration/plugin.ts',
      'emap-compute': 'src/runtime/plugins/compute/index.ts',
      'emap-analysis': 'src/runtime/plugins/analysis/index.ts',
      'emap-editor': 'src/runtime/presets/editor.ts',
      'emap-persistence': 'src/runtime/plugins/persistence/index.ts',
      'emap-viewer': 'src/runtime/presets/viewer.ts',
      'emap-contracts': 'src/runtime/contracts/index.ts',
      'emap-headless': 'src/runtime/presets/headless.ts',
      'emap-promise-with-resolvers': 'src/runtime/context/promise-with-resolvers.ts',
      'emap-ai': 'src/runtime/ai/index.ts',
      'emap-arrow': 'src/integrations/arrow/index.ts',
      'emap-maplibre': 'src/runtime/plugins/basemap/plugin.ts',
      'emap-geopackage': 'src/integrations/geopackage/index.ts',
      'emap-geotiff': 'src/integrations/geotiff/index.ts',
    },
    external: ['cordis', 'maplibre-gl', 'mapshaper', 'parquet-wasm'],
    onwarn: quietKnownCircularWarnings,
    output: {
      dir: 'dist',
      entryFileNames: '[name].mjs',
      chunkFileNames: 'emap-shared-[name]-[hash].mjs',
      format: 'es',
      hoistTransitiveImports: false,
      onlyExplicitManualChunks: true,
      manualChunks: presetChunks(),
      sourcemap: shouldWriteSourcemap,
      paths: { mapshaper: './mapshaper-vendor.mjs' },
    },
    plugins: [
      useExternalVendor(),
      optionalArrowPeer(),
      ...commonPlugins(),
      presetBoundaries(),
      postcss({ inject: true, minimize: isProduction }),
    ],
  },
  {
    input: 'src/integrations/arrow/index.ts',
    external: ['mapshaper', 'parquet-wasm'],
    onwarn: quietKnownCircularWarnings,
    treeshake: {
      moduleSideEffects: (id) => id.includes('apache-arrow') || !id.includes('node_modules'),
    },
    output: {
      file: 'dist/emap-arrow.js',
      format: 'iife',
      name: 'emapArrow',
      sourcemap: shouldWriteSourcemap,
      inlineDynamicImports: true,
      globals: { ...mapshaperGlobal, 'parquet-wasm': 'parquetWasm' },
    },
    plugins: [useExternalVendor(), ...commonPlugins()],
  },
  {
    input: 'src/integrations/duckdb/index.ts',
    external: ['cordis', '@duckdb/duckdb-wasm', 'apache-arrow', 'mapshaper'],
    onwarn: quietKnownCircularWarnings,
    output: {
      file: 'dist/emap-duckdb.mjs',
      format: 'es',
      sourcemap: shouldWriteSourcemap,
      paths: { mapshaper: './mapshaper-vendor.mjs' },
    },
    plugins: commonPlugins(),
  },

  // Worker bundle. Same external/global treatment, plus a banner that
  // pulls the vendor file in via importScripts at boot — workers don't
  // share the page's <script> globals, so the worker has to re-load
  // mapshaper-vendor.js itself. Relative URL: vendor file is expected to
  // live in the same directory as the worker bundle.
  {
    input: 'src/runtime/worker/mapshaper-worker.ts',
    external: ['mapshaper'],
    onwarn: quietKnownCircularWarnings,
    output: {
      file: workerOutput,
      format: 'iife',
      sourcemap: shouldWriteSourcemap,
      banner: "importScripts('mapshaper-vendor.js');",
      globals: mapshaperGlobal,
    },
    plugins: commonPlugins(),
  },
  {
    input: 'src/integrations/geopackage/worker-entry.ts',
    external: ['mapshaper'],
    onwarn: quietKnownCircularWarnings,
    output: {
      file: 'dist/emap-geopackage-worker.js',
      format: 'iife',
      sourcemap: shouldWriteSourcemap,
      inlineDynamicImports: true,
      banner: "importScripts('mapshaper-vendor.js');",
      globals: mapshaperGlobal,
    },
    plugins: [...commonPlugins(), copyGeoPackageWasm()],
  },
];
