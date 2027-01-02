// @vitest-environment jsdom
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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

async function bundle(entry = 'emap') {
  return import(/* @vite-ignore */ pathToFileURL(resolve(DIST, entry + '.mjs')).href);
}

async function loadEmap(): Promise<typeof import('../../src/index')> {
  return bundle();
}

d('shipped bundles are self-contained', () => {
  beforeAll(() => {
    if (distIsSelfContained()) return;
    runBin('rollup', ['-c', '--environment', 'BUILD:production']);
  }, 180_000);

  it('ships neither the mproj install dependency nor its embedded GeographicLib 1.48', () => {
    const { dependencies } = JSON.parse(readFileSync(resolve(REPO, 'package.json'), 'utf8'));
    expect(dependencies).not.toHaveProperty('mproj');
    expect(dependencies).not.toHaveProperty('geographiclib');
    const legacy = readdirSync(DIST).filter(
      (file) =>
        /\.m?js$/.test(file) &&
        /version_string\s*=\s*['"]1\.48['"]/.test(readFileSync(resolve(DIST, file), 'utf8')),
    );
    expect(legacy).toEqual([]);
  });

  it('projects and inverts a WGS84 equatorial degree with the bundled ellipsoidal geodesic', async () => {
    const { parseCrsString, getProjTransform } = (await bundle('mapshaper-vendor')).default
      .internal;
    const source = parseCrsString('+proj=longlat +datum=WGS84');
    const target = parseCrsString('+proj=aeqd +lat_0=0 +lon_0=0 +datum=WGS84');
    const [x, y] = getProjTransform(source, target)(1, 0);
    expect(x).toBeCloseTo((6378137 * Math.PI) / 180, 6);
    expect(y).toBeCloseTo(0, 6);
    const [lon, lat] = getProjTransform(target, source)(x, y);
    expect(lon).toBeCloseTo(1, 10);
    expect(lat).toBeCloseTo(0, 10);
  });

  it.each(STRICT)(
    '%s has zero require(...) calls',
    (f) => {
      const m = fileRequires(f);
      expect(m, `unexpected requires in dist/${f}: ${m.join(', ')}`).toEqual([]);
    },
    15_000,
  );

  it.each(VENDOR)('%s has only the documented-dead require("adm-zip")', (f) => {
    const others = fileRequires(f).filter((r) => r !== 'adm-zip');
    expect(others, `unexpected non-adm-zip requires in dist/${f}: ${others.join(', ')}`).toEqual(
      [],
    );
  });

  it('ships the exact sibling modules used by the classic script basemap', () => {
    const manifest = JSON.parse(readFileSync(resolve(REPO, 'package.json'), 'utf8'));
    const name = 'maplibre-gl-worker.mjs';
    expect(manifest.files).toContain('dist/' + name);
    const worker = readFileSync(resolve(DIST, name));
    expect(worker.length).toBeGreaterThan(0);
    expect(worker.equals(readFileSync(resolve(REPO, 'node_modules/maplibre-gl/dist', name)))).toBe(
      true,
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
    Object.assign(browserWindow, { structuredClone, TextEncoder, TextDecoder });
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

  it('leaves a host-owned module registry untouched', () => {
    const dom = new JSDOM('', { runScripts: 'outside-only', url: 'http://localhost/' });
    const codec = {};
    const browserWindow = dom.window as typeof dom.window & {
      modules: Record<string, unknown>;
    };
    try {
      browserWindow.modules = Object.freeze({ 'iconv-lite': codec });
      browserWindow.eval(readFileSync(resolve(DIST, 'mapshaper-vendor.js'), 'utf8'));
      expect(browserWindow.modules).toEqual({ 'iconv-lite': codec });
    } finally {
      dom.window.close();
    }
  });

  it('imports the headless analysis and DuckDB stack without adding browser globals', () => {
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
          import assert from 'node:assert/strict';
          const globals = ['window', 'document', 'mapshaper', 'modules'];
          const check = () => {
            for (const name of globals) assert.equal(name in globalThis, false, name);
          };
          check();
          const {createWorkspace} = await import('@mapseekai/emap/presets/headless');
          const {analysisPreset} = await import('@mapseekai/emap/analysis');
          const {duckDbPlugin} = await import('@mapseekai/emap/duckdb');
          check();
          const workspace = await createWorkspace({preset: analysisPreset});
          try {
            const provider = workspace.use(duckDbPlugin({
              runtime: { connect() { throw new Error('eager connection'); } },
            }));
            await provider.ready;
            await provider.dispose();
          } finally { await workspace.dispose(); }
          check();
        `,
      ],
      { cwd: REPO, encoding: 'utf8', timeout: 15_000 },
    );
  }, 20_000);

  it.each(['EPSG:4326', 'EPSG:3857', 'EPSG:999999'])(
    'runs the first vendor command with %s without creating a window',
    (crs) => {
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
            import assert from 'node:assert/strict';
            const {default: vendor} = await import('@mapseekai/emap/dist/mapshaper-vendor.mjs');
            const {Job, parseCommands, runParsedCommands, parseCrsString} = vendor.internal;
            const label = process.argv[1];
            const job = new Job();
            job.catalog.addDataset({
              layers: [{name: 'points', geometry_type: 'point', shapes: [[[1,1]], [[2,2]]]}],
              info: {crs_string: label},
            });
            const shifted = new Promise((resolve, reject) => {
              runParsedCommands(parseCommands('-affine shift=1,2'), job, (error, finished) => {
                if (error) reject(error);
                else resolve(finished.catalog.getDefaultTargets()[0].dataset);
              });
            });
            if (label === 'EPSG:999999') {
              await assert.rejects(shifted, /Unable to use projection [+]init=epsg:999999/);
            } else {
              const result = await shifted;
              assert.equal(result.info.crs_string, label);
              assert.deepEqual(result.layers[0].shapes, [[[2,3]], [[3,4]]]);
              const projection = parseCrsString(label);
              assert.equal(projection.is_latlong, label === 'EPSG:4326');
              assert.equal(projection.a, 6378137);
              if (label === 'EPSG:3857') assert.equal(projection.es, 0);
            }
            assert.equal('window' in globalThis, false);
          `,
          crs,
        ],
        { cwd: REPO, encoding: 'utf8', timeout: 15_000 },
      );
    },
    20_000,
  );

  it('shares Arrow tables with a host Apache Arrow encoder in both geometry encodings', () => {
    const result = execFileSync(process.execPath, ['test/fixtures/consumer/arrow.mjs'], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(result).toContain('round trip succeeded. native');
    expect(result).toContain('round trip succeeded. wkb');
  }, 20_000);

  it('uses one upstream Cordis instance across published ESM entry points', () => {
    const result = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import assert from 'node:assert/strict';
      import { Context } from 'cordis';
      import * as api from '@mapseekai/emap';
      import { Context as ExportedContext } from '@mapseekai/emap/runtime';
      import { mutationPlugin } from '@mapseekai/emap/presets/editor';
      assert.equal(ExportedContext,Context);
      assert.equal('TopologySource' in api,false);
      const workspace=await api.createWorkspace();
      try{
        assert.ok(workspace.ctx instanceof Context && Context.is(workspace.ctx));
        assert.equal(workspace.services.has('mutation'),false);
        const handle=workspace.use(mutationPlugin);
        await handle.ready;
        const held=workspace.mutation;
        assert.equal(typeof held.begin,'function');
        await handle.dispose();
        assert.equal(workspace.services.has('mutation'),false);
        assert.throws(()=>held.begin(),{code:'SERVICE_DISPOSED'});
      }finally{await workspace.dispose();}
      assert.equal(workspace.services.list().length,0);
      console.log('native Cordis identity and cross-entry lifecycle verified');
    `,
      ],
      { cwd: REPO, encoding: 'utf8', timeout: 30_000 },
    );
    expect(result).toContain('native Cordis identity and cross-entry lifecycle verified');
  }, 35_000);

  it.each(['@mapseekai/emap', '@mapseekai/emap/runtime'])(
    'updates Cordis fibers through %s without a native Promise.withResolvers',
    (entry) => {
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
    },
    35_000,
  );

  it('does not embed full EPSG metadata in the browser ESM bundle', () => {
    const code = readFileSync(resolve(DIST, 'emap.mjs'), 'utf8');
    expect(Buffer.byteLength(code, 'utf8')).toBeLessThan(5_000_000);
    expect(code).not.toContain('China Geodetic Coordinate System 2000');
    expect(code).not.toContain('China - onshore and offshore.');
  });

  it.each([
    ['emap.mjs', 'createWorkspace'],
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
    const { createWorkspace } = await loadEmap();
    const geojson =
      '{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"id":1},' +
      '"geometry":{"type":"Polygon","coordinates":[[[0,0],[0,1],[1,1],[1,0],[0,0]]]}}]}';
    const content = Uint8Array.from(Buffer.from(geojson, 'utf8'));
    const workspace = await createWorkspace();
    try {
      await workspace.addSource('t', { type: 'vector', data: content, format: 'geojson' });
      expect(workspace.getSource('t')?.getLayers()[0]).toMatchObject({
        geometry_type: 'polygon',
        featureCount: 1,
      });
    } finally {
      await workspace.dispose();
    }
  }, 30_000);

  it.each(['geojson', 'shapefile'])(
    'exports %s from a fresh browser source with default WGS84 metadata',
    (format) => {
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
      const {createWorkspace}=await import('@mapseekai/emap');
      const workspace=await createWorkspace();
      const feature = {
        type: 'Feature',
        properties: { id: 'feature-42' },
        geometry: { type: 'LineString', coordinates: [[1, 2], [3, 4]] },
      };
      const content = new TextEncoder().encode(JSON.stringify({
        type: 'FeatureCollection', features: [feature],
      }));
      await workspace.addSource('fresh',{type:'vector',data:content,name:'places',format:'geojson'});
      assert.equal(workspace.crs.coordinateSystem,'EPSG:4326');
      const layerId=workspace.getSource('fresh').getLayers()[0].id;
      assert.match(layerId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

      const format = ${JSON.stringify(format)};
      const bytes=await workspace.sources.exportSource('fresh',{format});
      if (format === 'geojson') {
        const geojson = new TextDecoder().decode(bytes);
        const [actual]=JSON.parse(geojson).features;
        assert.deepEqual(actual.geometry,feature.geometry);
        assert.deepEqual(actual.properties,feature.properties);
        assert.ok(actual.id!==undefined);
        assert.ok(!geojson.includes(layerId));
      } else {
        const projection = unzipSync(bytes)['places.prj'];
        assert.ok(projection, 'Shapefile export should contain places.prj');
        assert.match(new TextDecoder().decode(projection), /WGS[_ ]?(1984|84)/);
      }
      await workspace.dispose();
      console.log('fresh browser export verified');
    `,
        ],
        { cwd: REPO, encoding: 'utf8', timeout: 15_000 },
      );
      expect(result).toContain('fresh browser export verified');
    },
    20_000,
  );

  it.each(['EPSG:4326', 'EPSG:3857'])(
    'round-trips a %s workspace across isolated browser instances',
    async (crs) => {
      const { createWorkspace } = await loadEmap();
      const { archivePlugin, snapshotPlugin, MemoryAssetStore } = (await bundle(
        'emap-persistence',
      )) as typeof import('../../src/runtime/plugins/persistence');
      const options = { assets: new MemoryAssetStore(), plugins: [archivePlugin, snapshotPlugin] };
      const original = await createWorkspace({ ...options, crs });
      const restored = await createWorkspace(options);
      try {
        await original.addSource('points', {
          type: 'vector',
          data: {
            type: 'Feature',
            id: 17,
            properties: { value: 'Café' },
            geometry: { type: 'Point', coordinates: [1, 2] },
          },
        });
        const id = original.getSource('points')!.getLayers()[0].id;
        expect(id).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
        const snapshot = await original.snapshot.capture();
        await restored.snapshot.restore(structuredClone(snapshot));
        expect(restored.crs?.coordinateSystem).toBe(crs);
        expect(restored.getSource('points')?.getLayers()[0]?.id).toBe(id);
        expect(
          restored.getProperties({ sourceId: 'points', dataLayerId: id, featureId: 17 }),
        ).toEqual({ value: 'Café' });
      } finally {
        await original.dispose();
        await restored.dispose();
      }
    },
  );

  it('loads KML through the shipped browser ESM bundle', async () => {
    const { createWorkspace } = await loadEmap();
    const kml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<kml xmlns="http://www.opengis.net/kml/2.2"><Document>' +
      '<Placemark><name>box</name><Polygon><outerBoundaryIs><LinearRing>' +
      '<coordinates>0,0 1,0 1,1 0,1 0,0</coordinates>' +
      '</LinearRing></outerBoundaryIs></Polygon></Placemark></Document></kml>';
    const content = Uint8Array.from(Buffer.from(kml, 'utf8'));
    const workspace = await createWorkspace();
    try {
      await workspace.addSource('t-kml', { type: 'vector', format: 'kml', data: content });
      expect(
        workspace
          .getSource('t-kml')
          ?.getLayers()
          .map((layer) => layer.geometry_type),
      ).toEqual(['polygon']);
    } finally {
      await workspace.dispose();
    }
  }, 30_000);

  it('reprojects GeoJSON through the shipped browser ESM bundle', async () => {
    const { createWorkspace } = await loadEmap();
    const geojson =
      '{"type":"FeatureCollection","features":[{"type":"Feature","properties":{},' +
      '"geometry":{"type":"Point","coordinates":[116.4,39.9]}}]}';
    const content = Uint8Array.from(Buffer.from(geojson, 'utf8'));
    const workspace = await createWorkspace({ crs: 'EPSG:3857' });
    try {
      await workspace.addSource('projection', { type: 'vector', format: 'geojson', data: content });
      const layer = workspace.getSource('projection')!.getLayers()[0];
      const ref = { sourceId: 'projection', dataLayerId: layer.id };
      const id = workspace.features.ids(ref).items[0];
      expect(workspace.features.bounds({ ...ref, featureId: id })![0]).toBeCloseTo(12957588.728, 1);
      expect(workspace.crs?.coordinateSystem).toBe('EPSG:3857');
    } finally {
      await workspace.dispose();
    }
  }, 30_000);

  it('a .dbf shapefile ZIP does not cause a dynamic-require crash', async () => {
    const { createWorkspace } = await loadEmap();
    const { zipSync, strToU8 } = await import('fflate');
    const zip = zipSync({
      'm.shp': new Uint8Array([0, 0, 39, 10]),
      'm.shx': new Uint8Array([0, 0, 39, 10]),
      'm.dbf': strToU8('dummy'),
    });
    const workspace = await createWorkspace();
    try {
      await expect(
        workspace.addSource('t2', { type: 'vector', format: 'zip', data: zip }),
      ).rejects.not.toThrow(/Dynamic require of|Could not dynamically require/);
      expect(workspace.hasSource('t2')).toBe(false);
    } finally {
      await workspace.dispose();
    }
  });
});
