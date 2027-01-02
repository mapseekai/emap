import { gzipSync } from 'node:zlib';

const profiles = ['runtime', 'contracts', 'headless', 'viewer', 'editor', 'display', 'controls'];
const headlessPlugins = new Set([
  'emap-ai.mjs',
  'emap-analysis.mjs',
  'emap-arrow.mjs',
  'emap-collaboration.mjs',
  'emap-compute.mjs',
  'emap-data.mjs',
  'emap-geopackage.mjs',
  'emap-geotiff.mjs',
  'emap-persistence.mjs',
]);
const readOnly = new Set([
  'emap-headless.mjs',
  'emap-viewer.mjs',
  'emap-display.mjs',
  'emap-controls.mjs',
]);
const optional =
  /(?:^|\/)(?:@duckdb|apache-arrow|parquet-wasm|maplibre-gl|mapshaper(?:-vendor\.mjs)?|geotiff|sql\.js)(?:\/|$)|^src\/(?:integrations\/(?:duckdb|geopackage|arrow|geotiff|rust)\/|runtime\/plugins\/(?:analysis|compute|collaboration|persistence)\/)/;
const editing =
  /^src\/(?:engine\/(?:editing|operations)\/|runtime\/plugins\/(?:editing|history|operations)\/)/;
const display =
  /(?:^|\/)(?:@luma\.gl|@loaders\.gl)(?:\/|$)|^src\/(?:ui\/|engine\/(?:view|rendering)\/|integrations\/luma\/|runtime\/plugins\/(?:scene|view|display|basemap)\/)/;
const gis = /^src\/(?:domain|engine|integrations|ui|runtime\/(?:presets|plugins))\//;

function relativeName(id) {
  const path = id.replaceAll('\\', '/').replaceAll('\0', '');
  const dependency = path.lastIndexOf('/node_modules/');
  if (dependency !== -1) return path.slice(dependency + 14);
  const local = path.lastIndexOf('/src/');
  return local === -1 ? path : path.slice(local + 1);
}

function forbidden(main, id) {
  if (headlessPlugins.has(main)) return display.test(id);
  if (optional.test(id)) return true;
  if (main === 'emap-runtime.mjs' && gis.test(id)) return true;
  if (main === 'emap-headless.mjs' && display.test(id)) return true;
  return readOnly.has(main) && editing.test(id);
}

export function verifyEntryGraph(bundle, main) {
  const queue = [[main]];
  const files = new Set();
  const lazy = new Set();
  let rawBytes = 0;
  let gzipBytes = 0;
  for (const path of queue) {
    const name = path.at(-1);
    if (files.has(name)) continue;
    const chunk = bundle[name];
    if (chunk?.type !== 'chunk') throw new Error('Missing eager chunk ' + path.join(' → '));
    if (
      main === 'emap-contracts.mjs' &&
      (chunk.imports.length ||
        chunk.dynamicImports.length ||
        !/^(?:export\s*\{\s*\};?)?$/.test(chunk.code.trim()))
    ) {
      throw new Error(main + ' must remain type-only');
    }
    for (const id of chunk.moduleIds) {
      const local = relativeName(id);
      if (forbidden(main, local))
        throw new Error('Unexpected eager dependency ' + [...path, local].join(' → '));
    }
    files.add(name);
    rawBytes += Buffer.byteLength(chunk.code);
    gzipBytes += gzipSync(chunk.code).length;
    for (const id of chunk.imports) {
      if (forbidden(main, relativeName(id)))
        throw new Error('Unexpected eager import ' + [...path, id].join(' → '));
      if (bundle[id] || id.endsWith('.mjs') || id.startsWith('.')) queue.push([...path, id]);
    }
    for (const id of chunk.dynamicImports) lazy.add(id);
  }
  return { files: [...files], rawBytes, gzipBytes, lazy: [...lazy].filter((id) => !files.has(id)) };
}

export function presetBoundaries() {
  return {
    name: 'preset-boundaries',
    generateBundle(_, bundle) {
      const entries = profiles.map((name) => 'emap-' + name + '.mjs');
      for (const entry of [...entries, ...headlessPlugins, 'emap.mjs']) {
        const { files, rawBytes, gzipBytes, lazy } = verifyEntryGraph(bundle, entry);
        console.log(
          entry +
            ' • ' +
            files.length +
            ' eager files, ' +
            rawBytes +
            ' bytes (' +
            gzipBytes +
            ' gzip), ' +
            lazy.length +
            ' lazy imports',
        );
      }
    },
  };
}
