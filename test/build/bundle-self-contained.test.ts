// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { JSDOM } from 'jsdom';
import { beforeAll, describe, expect, it } from 'vitest';
import { browserRuntimeImports } from '../../scripts/browser-runtime-imports.mjs';

const REPO = resolve(__dirname, '../..');
const DIST = resolve(REPO, 'dist');
const STRICT = ['emap.mjs', 'emap.js', 'emap-worker.js'];
const VENDOR = ['mapshaper-vendor.js', 'mapshaper-vendor.mjs'];
const bin = (name: string) =>
  resolve(REPO, 'node_modules/.bin', process.platform === 'win32' ? `${name}.cmd` : name);
const runBin = (name: string, args: string[]) => {
  if (process.platform === 'win32') {
    return execFileSync('cmd', ['/c', bin(name), ...args], { stdio: 'pipe' });
  }
  return execFileSync(bin(name), args, { stdio: 'pipe' });
};

function fileRequires(file: string): string[] {
  const p = resolve(DIST, file);
  if (!existsSync(p)) return ['<missing>'];
  return [
    ...new Set(
      browserRuntimeImports(readFileSync(p, 'utf8'), p)
        .filter(({ kind }) => kind === 'require')
        .map(({ specifier }) => specifier),
    ),
  ];
}

function distIsSelfContained(): boolean {
  const strictClean = STRICT.every((f) => fileRequires(f).length === 0);
  const vendorClean = VENDOR.every(
    (f) => fileRequires(f).filter((r) => r !== 'adm-zip').length === 0,
  );
  return strictClean && vendorClean;
}

const d = describe;

it('reads runtime imports from code while skipping diagnostic strings', () => {
  const source = `
    import fs from 'node:fs';
    import('node:path');
    require$1('assert');
    throw new Error("Use require('stream') to enable streaming.");
  `;
  expect(browserRuntimeImports(source, 'fixture.js')).toEqual([
    { kind: 'import', specifier: 'node:fs' },
    { kind: 'import', specifier: 'node:path' },
    { kind: 'require', specifier: 'assert' },
  ]);
});

async function loadEmap() {
  return import(/* @vite-ignore */ pathToFileURL(resolve(DIST, 'emap.mjs')).href);
}

function waitForLoad(src: any, input: any): Promise<void> {
  return new Promise((res, rej) => {
    const ok = () => {
      cleanup();
      res();
    };
    const bad = (e: any) => {
      cleanup();
      rej(e?.error ?? e);
    };
    const cleanup = () => {
      src.off('data', ok);
      src.off('error', bad);
    };
    src.on('data', ok);
    src.on('error', bad);
    src.setData(input);
  });
}

d('shipped bundles are self-contained', () => {
  beforeAll(() => {
    if (distIsSelfContained()) return;
    runBin('rollup', ['-c', '--environment', 'BUILD:production']);
  }, 180_000);

  it.each(STRICT)('%s has zero require(...) calls', (f) => {
    const m = fileRequires(f);
    expect(m, `unexpected requires in dist/${f}: ${m.join(', ')}`).toEqual([]);
  });

  it.each(VENDOR)('%s has only the documented-dead require("adm-zip")', (f) => {
    const others = fileRequires(f).filter((r) => r !== 'adm-zip');
    expect(others, `unexpected non-adm-zip requires in dist/${f}: ${others.join(', ')}`).toEqual(
      [],
    );
  });

  it('bootstraps the browser bundles without global Buffer or process', () => {
    const dom = new JSDOM('', { runScripts: 'outside-only', url: 'http://localhost/' });
    const browserWindow = dom.window as typeof dom.window & {
      Buffer?: unknown;
      process?: unknown;
      mapshaper?: unknown;
      emap?: { Emap?: unknown };
    };
    browserWindow.URL.createObjectURL = () => 'blob:http://localhost/emap-test';
    browserWindow.URL.revokeObjectURL = () => {};

    try {
      expect(browserWindow.Buffer).toBeUndefined();
      expect(browserWindow.process).toBeUndefined();

      browserWindow.eval(readFileSync(resolve(DIST, 'mapshaper-vendor.js'), 'utf8'));
      browserWindow.eval(readFileSync(resolve(DIST, 'emap.js'), 'utf8'));

      expect(browserWindow.mapshaper).toEqual(expect.any(Object));
      expect(browserWindow.emap?.Emap).toEqual(expect.any(Function));
      expect(browserWindow.Buffer).toBeUndefined();
      expect(browserWindow.process).toBeUndefined();
    } finally {
      dom.window.close();
    }
  });

  it.each([
    { encoding: 'utf8', record: { name: 'Málaga 北京', count: 7 } },
    { encoding: 'gbk', record: { 名称: '北京', count: 7 } },
  ])('round-trips released Mapshaper DBF attributes with $encoding', ({ encoding, record }) => {
    const dom = new JSDOM('', { runScripts: 'outside-only', url: 'http://localhost/' });
    const browserWindow = dom.window as typeof dom.window & {
      mapshaper?: typeof import('mapshaper').default;
    };
    try {
      browserWindow.eval(readFileSync(resolve(DIST, 'mapshaper-vendor.js'), 'utf8'));
      const runtime = browserWindow.mapshaper!.internal;
      const options = { format: 'dbf', encoding };
      const files = runtime.exportFileContent(
        { layers: [{ name: 'places', shapes: null, data: new runtime.DataTable([record]) }] },
        options,
      );
      expect(files.map((file) => file.filename)).toEqual(['places.dbf']);
      const imported = Reflect.construct(runtime.ShapefileTable, [
        files[0].content,
        encoding,
      ]) as InstanceType<typeof runtime.ShapefileTable>;
      expect(imported.getFields?.()).toEqual(Object.keys(record));
      expect(imported.getRecords?.()).toEqual([record]);
    } finally {
      dom.window.close();
    }
  });

  it('preserves a preregistered browser Mapshaper codec', () => {
    const dom = new JSDOM('', { runScripts: 'outside-only', url: 'http://localhost/' });
    const codec = {};
    const browserWindow = dom.window as typeof dom.window & {
      modules: Record<string, unknown>;
    };
    try {
      browserWindow.modules = { 'iconv-lite': codec };
      browserWindow.eval(readFileSync(resolve(DIST, 'mapshaper-vendor.js'), 'utf8'));
      expect(browserWindow.modules['iconv-lite']).toBe(codec);
    } finally {
      dom.window.close();
    }
  });

  it('uses one upstream Cordis instance across published ESM entry points', () => {
    const result = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import assert from 'node:assert/strict';
      import { Context, Fiber } from 'cordis';
      import * as api from '@mapseekai/emap';
      import { Context as ExportedContext, inspectContext } from '@mapseekai/emap/context';
      import { arrowFormatsPlugin } from '@mapseekai/emap/arrow';
      assert.equal(ExportedContext, Context);
      for (const name of ['PluginRuntime', 'EffectScope', 'ServiceRegistry', 'serviceKey']) assert.ok(!(name in api));
      const map = await api.Emap.create({ preset: 'headless' });
      try {
        assert.ok(map.ctx instanceof Context && Context.is(map.ctx));
        for (const name of ['runtime', 'services', 'getService', 'use']) assert.ok(!(name in map));
        const fiber = map.ctx.use(arrowFormatsPlugin);
        assert.ok(fiber instanceof Fiber);
        await fiber;
        assert.equal(map.formats.list().length, 1);
        await fiber.dispose();
        assert.equal(map.formats.list().length, 0);
      } finally { await map.dispose(); }
      assert.equal(inspectContext(map.ctx).length, 0);
      console.log('native Cordis identity and cross-entry lifecycle verified');
    `,
      ],
      { cwd: REPO, encoding: 'utf8', timeout: 30_000 },
    );
    expect(result).toContain('native Cordis identity and cross-entry lifecycle verified');
  }, 35_000);

  it.each([
    '@mapseekai/emap',
    '@mapseekai/emap/context',
  ])('updates Cordis fibers through %s without a native Promise.withResolvers', (entry) => {
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
          import assert from 'node:assert/strict';
          delete Promise.withResolvers;
          const { Context } = await import(process.argv[1]);
          const ctx = new Context();
          const applied = [];
          const fiber = ctx.use({ apply(_ctx, config) { applied.push(config); } }, 1);
          try {
            await fiber;
            await fiber.update(2);
            await fiber;
            assert.deepEqual(applied, [1, 2]);
            class Subclass extends Promise {}
            const { promise, resolve } = Subclass.withResolvers();
            assert.ok(promise instanceof Subclass);
            resolve(42);
            assert.equal(await promise, 42);
          } finally { await ctx.fiber.dispose(); }
        `,
        entry,
      ],
      { cwd: REPO, encoding: 'utf8', timeout: 30_000 },
    );
  }, 35_000);

  it('does not embed full EPSG metadata in the browser ESM bundle', () => {
    const code = readFileSync(resolve(DIST, 'emap.mjs'), 'utf8');
    expect(Buffer.byteLength(code, 'utf8')).toBeLessThan(5_000_000);
    expect(code).not.toContain('China Geodetic Coordinate System 2000');
    expect(code).not.toContain('China - onshore and offshore.');
  });

  it.each([
    ['emap.mjs', 'TopologySource'],
    ['emap-duckdb.mjs', 'createDuckDbRuntimeFromJsDelivr'],
  ])('%s survives esbuild browser pre-bundling with a require shim present', (file, exportName) => {
    const dir = mkdtempSync(resolve(tmpdir(), 'emap-esbuild-'));
    const entry = resolve(dir, 'entry.mjs');
    const bundle = resolve(dir, 'bundle.mjs');
    writeFileSync(
      entry,
      `import { ${exportName} as api } from ${JSON.stringify(resolve(DIST, file))};\n` +
        'globalThis.__emapPublishedApi = api;\n',
    );

    runBin('esbuild', [
      entry,
      '--bundle',
      '--format=esm',
      '--platform=browser',
      `--outfile=${bundle}`,
      '--log-level=warning',
    ]);
    const bundled = readFileSync(bundle, 'utf8');
    expect(bundled).toContain('__require');

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `globalThis.window = globalThis.window || {};\n` +
          `globalThis.window.document = globalThis.window.document || {};\n` +
          `await import(${JSON.stringify(pathToFileURL(bundle).href)});\n`,
      ],
      { stdio: 'pipe' },
    );
  });

  it('loads valid GeoJSON with no dynamic-require failure', async () => {
    const { TopologySource } = await loadEmap();
    const geojson =
      '{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"id":1},' +
      '"geometry":{"type":"Polygon","coordinates":[[[0,0],[0,1],[1,1],[1,0],[0,0]]]}}]}';
    const content = Uint8Array.from(Buffer.from(geojson, 'utf8'));
    const src = new TopologySource('t');
    await expect(waitForLoad(src, { filename: 't.geojson', content })).resolves.toBeUndefined();
  }, 30_000);

  it.each([
    'geojson',
    'shapefile',
  ])('exports %s from a fresh browser source with default WGS84 metadata', (format) => {
    const result = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import assert from 'node:assert/strict';
      import { unzipSync } from 'fflate';
      process.once('uncaughtException', (error) => {
        console.error(String(error));
        process.exitCode = 1;
      });
      globalThis.window = { document: {} };
      const { TopologySource } = await import('@mapseekai/emap');
      const source = new TopologySource('fresh');
      const feature = {
        type: 'Feature',
        properties: { id: 'feature-42' },
        geometry: { type: 'LineString', coordinates: [[1, 2], [3, 4]] },
      };
      const content = new TextEncoder().encode(JSON.stringify({
        type: 'FeatureCollection', features: [feature],
      }));
      await source.setData({ filename: 'places.geojson', content });
      assert.equal(source.getCRS(), 'EPSG:4326');
      const layerId = source.getLayers()[0].id;
      assert.match(layerId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

      const format = ${JSON.stringify(format)};
      const blob = await source.export({ format });
      if (format === 'geojson') {
        const geojson = await blob.text();
        assert.deepEqual(JSON.parse(geojson).features, [feature]);
        assert.ok(!geojson.includes(layerId));
      } else {
        const projection = unzipSync(new Uint8Array(await blob.arrayBuffer()))['places.prj'];
        assert.ok(projection, 'Shapefile export should contain places.prj');
        assert.match(new TextDecoder().decode(projection), /WGS[_ ]?(1984|84)/);
      }
      console.log('fresh browser export verified');
    `,
      ],
      { cwd: REPO, encoding: 'utf8', timeout: 15_000 },
    );
    expect(result).toContain('fresh browser export verified');
  }, 20_000);

  it.each([
    'EPSG:4326',
    'EPSG:3857',
  ])('migrates an older %s workspace snapshot in the browser bundle', async (crs) => {
    const { Emap, getDefaultMapshaperAdapter } = await loadEmap();
    const adapter = getDefaultMapshaperAdapter();
    const legacy = await adapter.exportDatasetsToPack(
      [
        {
          info: { crs_string: crs },
          layers: [{ name: 'points', geometry_type: 'point', shapes: [[[1, 2]]] }],
        },
      ],
      { compact: false },
    );
    legacy.emap = { version: 1, sources: [{ id: 'legacy' }] };

    const map = await Emap.create({ preset: 'headless' });
    try {
      await expect(map.loadSnapshot(adapter.pack(legacy))).resolves.toEqual(['legacy']);
      const id = map.getSource('legacy')?.getLayers()[0]?.id;
      expect(id).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
      await map.loadSnapshot(await map.exportSnapshot({ compact: false }));
      expect(map.getCRS()).toBe(crs);
      expect(map.getSource('legacy')?.getLayers()[0]?.id).toBe(id);
    } finally {
      await map.dispose();
    }
  });

  it('loads KML through the shipped browser ESM bundle', async () => {
    const { TopologySource } = await loadEmap();
    const kml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<kml xmlns="http://www.opengis.net/kml/2.2"><Document>' +
      '<Placemark><name>box</name><Polygon><outerBoundaryIs><LinearRing>' +
      '<coordinates>0,0 1,0 1,1 0,1 0,0</coordinates>' +
      '</LinearRing></outerBoundaryIs></Polygon></Placemark></Document></kml>';
    const content = Uint8Array.from(Buffer.from(kml, 'utf8'));
    const src = new TopologySource('t-kml');
    await expect(waitForLoad(src, { filename: 't.kml', content })).resolves.toBeUndefined();
    expect(src.getLayers().map((l: { geometry_type: string | null }) => l.geometry_type)).toEqual([
      'polygon',
    ]);
  }, 30_000);

  it('reprojects GeoJSON through the shipped browser ESM bundle', async () => {
    const { TopologySource } = await loadEmap();
    const geojson =
      '{"type":"FeatureCollection","features":[{"type":"Feature","properties":{},' +
      '"geometry":{"type":"Point","coordinates":[116.4,39.9]}}]}';
    const content = Uint8Array.from(Buffer.from(geojson, 'utf8'));
    const src = new TopologySource('projection');
    await waitForLoad(src, { filename: 'projection.geojson', content });

    await expect(src.reproject('EPSG:3857')).resolves.toBeUndefined();
    expect(src.getCRS()).toBe('EPSG:3857');
  }, 30_000);

  it('a .dbf shapefile ZIP does not cause a dynamic-require crash', async () => {
    const { TopologySource } = await loadEmap();
    const { zipSync, strToU8 } = await import('fflate');
    const zip = zipSync({
      'm.shp': new Uint8Array([0, 0, 39, 10]),
      'm.shx': new Uint8Array([0, 0, 39, 10]),
      'm.dbf': strToU8('dummy'),
    });
    const src = new TopologySource('t2');
    try {
      await waitForLoad(src, { filename: 'm.zip', content: zip });
    } catch (err) {
      expect(String(err)).not.toMatch(/Dynamic require of|Could not dynamically require/);
    }
  });
});
