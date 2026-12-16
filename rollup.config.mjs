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
import { transform } from 'esbuild';

function copyControlsCss() {
  return {
    name: 'copy-controls-css',
    writeBundle() {
      copyFileSync('node_modules/bidi-js/LICENSE.txt', 'dist/bidi-LICENSE.txt');
      copyFileSync('node_modules/pbf/LICENSE', 'dist/pbf-LICENSE.txt');
      copyFileSync('src/ui/controls.css', 'dist/emap.css');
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

// Vite's CJS shim supplies require even in the browser. Let Mapshaper use
// the registry installed by browser-shim before bundling or minification.
function preferBrowserMapshaperModules() {
  return {
    name: 'prefer-browser-mapshaper-modules',
    transform(code, id) {
      if (!id.replaceAll('\\', '/').endsWith('/node_modules/mapshaper/mapshaper.js')) return null;
      const gate = "if (typeof require == 'function') {";
      if (code.split(gate).length !== 2 || !code.includes('return window.modules[name]')) {
        this.error('Mapshaper module loader changed; review the browser shim.');
      }
      return {
        code: code.replace(
          gate,
          "if (typeof window != 'object' && typeof require == 'function') {",
        ),
        map: null,
      };
    },
  };
}

// mproj@0.1.x ships ESM/CJS bundles, but its init-file fallback still embeds
// Node-only require("fs") / require("path") calls for loading nad/epsg files.
// emap browser bundles are self-contained; CRS library definitions must be
// preloaded into mproj's libcache instead of read from disk at runtime.
function browserSafeMprojInitFallback() {
  const readLibPattern =
    /function mproj_read_lib_anycase\(libFile\) \{[\s\S]*?return contents;\n\}/;
  const replacement = [
    'function mproj_read_lib_anycase(libFile) {',
    "  fatal('unable to read from \\'init\\' file named ' + libFile);",
    '}',
  ].join('\n');

  return {
    name: 'browser-safe-mproj-init-fallback',
    transform(code, id) {
      const normalizedId = id.replaceAll('\\', '/');
      if (!normalizedId.includes('/node_modules/mproj/dist/')) return null;
      if (!code.includes('function mproj_read_lib_anycase')) return null;
      const patched = code.replace(readLibPattern, replacement);
      if (patched === code) {
        this.error('Unable to patch mproj init-file fallback');
      }
      return { code: patched, map: null };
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
    warning.names[0] === 'emap-services'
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
    nodePolyfills(),
    browserSafeMprojInitFallback(),
    esbuildTypeScript(),
    isProduction && terser(),
  ];
}

function mapshaperVendorPlugins() {
  const require = createRequire(import.meta.url);
  const fromMapshaper = createRequire(require.resolve('mapshaper'));
  return [
    preferBrowserMapshaperModules(),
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
    input: 'src/index.ts',
    external: ['mapshaper'],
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
      ...commonPlugins(),
      postcss({ inject: true, minimize: isProduction }),
      copyControlsCss(),
    ],
  },
  // Browser ESM bundle for Vite/Webpack/Bun consumers. mapshaper is EXTERNAL
  // here and rewritten to the sibling ESM vendor — it must NOT go through
  // @rollup/plugin-commonjs (that path produced the Friction #8 fragility:
  // dead require("adm-zip") and a runtime-throwing iconv-lite helper).
  {
    input: {
      emap: 'src/index.ts',
      'emap-context': 'src/runtime/context/index.ts',
      'emap-promise-with-resolvers': 'src/runtime/context/promise-with-resolvers.ts',
      'emap-services': 'src/runtime/services/index.ts',
      'emap-providers': 'src/runtime/providers/index.ts',
      'emap-plugins': 'src/runtime/plugins/index.ts',
      'emap-presets': 'src/runtime/presets/index.ts',
      'emap-ai': 'src/runtime/ai/index.ts',
      'emap-maplibre': 'src/integrations/maplibre/index.ts',
      'emap-geopackage': 'src/integrations/geopackage/index.ts',
      'emap-geotiff': 'src/integrations/geotiff/index.ts',
    },
    external: ['cordis', 'maplibre-gl', 'mapshaper'],
    onwarn: quietKnownCircularWarnings,
    output: {
      dir: 'dist',
      entryFileNames: '[name].mjs',
      chunkFileNames: 'emap-shared-[name]-[hash].mjs',
      format: 'es',
      hoistTransitiveImports: false,
      sourcemap: shouldWriteSourcemap,
      paths: { mapshaper: './mapshaper-vendor.mjs' },
    },
    plugins: [...commonPlugins(), postcss({ inject: true, minimize: isProduction })],
  },
  {
    input: 'src/integrations/arrow/index.ts',
    external: ['cordis', 'maplibre-gl', 'mapshaper', 'parquet-wasm'],
    onwarn: quietKnownCircularWarnings,
    treeshake: {
      moduleSideEffects: (id) => id.includes('apache-arrow') || !id.includes('node_modules'),
    },
    output: {
      file: 'dist/emap-arrow.mjs',
      format: 'es',
      sourcemap: shouldWriteSourcemap,
      paths: { mapshaper: './mapshaper-vendor.mjs' },
    },
    plugins: commonPlugins(),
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
    plugins: commonPlugins(),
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
    input: 'src/engine/worker/mapshaper-worker.ts',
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
