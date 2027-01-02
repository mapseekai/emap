import { readFileSync } from 'node:fs';
import type { MapshaperDataset } from '../../../src/shared/types/mapshaper-types';
import { defaultDataAdapters } from '../../../src/runtime/plugins/data/adapters';
import { projectVectorDataset } from '../../../src/engine/data/project';
import { createRequire } from 'node:module';
import { createDataTable } from '../../../src/domain/data/table';
import { createArcCollection } from '../../../src/domain/data/arcs';
import { fromMapshaperDataset } from '../../../src/integrations/mapshaper/formats/decode';
import { projectFields } from '../../../src/engine/compute/exchange';
import {
  makeTable,
  tableToIPC,
  tableFromIPC,
  Int32,
  Int64,
  Table,
  vectorFromArray,
} from 'apache-arrow';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { stageGeoJSON } from '../../../src/engine/data/geojson';
import type { VectorDataset } from '../../../src/domain/data/dataset';
import { CRSDefinitions } from '../../../src/domain/geo/crs/crs';
import { toMapshaperDataset } from '../../../src/integrations/mapshaper/topology/native';
import { attributeFilter } from '../../../src/integrations/duckdb/selection';
import { buffer } from '../../../src/integrations/duckdb/proximity';
import { dissolve } from '../../../src/integrations/duckdb/aggregate';
import { intersect } from '../../../src/integrations/duckdb/overlay';
import { area } from '../../../src/integrations/duckdb/attributes';
import {
  runDuckDbTool,
  runDuckDbAnalysis,
  createDuckDbBackend,
  type DuckDbRuntime,
} from '../../../src/integrations/duckdb';
import { ComputeRegistry } from '../../../src/engine/compute/registry';
import { ComputeMemory } from '../../../src/engine/compute/memory';
import { mapshaperRangeBackend } from '../../../src/runtime/plugins/compute/plugin';
import { readDatasetPages, datasetPages } from '../../../src/engine/compute/worker-pages';

function fixture(id: string, features: unknown[]): VectorDataset {
  const { layers, arcs } = stageGeoJSON(
    { type: 'FeatureCollection', features },
    { sourceId: id, layerId: id, name: id },
  );
  return { kind: 'vector', id, name: id, layers, arcs, info: { crs: CRSDefinitions.WebMercator } };
}

function observations(size: number, coordinates?: number[][]) {
  const north = Math.max(180, Math.ceil(size / 64) * 10 + 10);
  const input = fixture(
    'sites',
    Array.from({ length: size }, (_, i) => ({
      type: 'Feature',
      properties: { score: i % 11, station: 'station-' + i },
      geometry: {
        type: 'Point',
        coordinates: coordinates?.[i] ?? [(i % 64) * 10, Math.floor(i / 64) * 10],
      },
    })),
  );
  const mask = fixture(
    'counties',
    Array.from({ length: 8 }, (_, i) => {
      const x = i * 80;
      return {
        type: 'Feature',
        properties: { row_index: i },
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [x, -3],
              [x, north],
              [x + 75, north],
              [x + 75, -3],
              [x, -3],
            ],
          ],
        },
      };
    }),
  );
  return {
    input,
    mask,
    options: {
      layerId: input.id,
      mask,
      maskLayerId: mask.id,
      field: 'score',
      minimum: 5,
      distance: 9,
    },
  };
}

async function sampleFiles() {
  const project = async (id: string, name: string) => {
    const collection = JSON.parse(
      readFileSync('packages/examples/public/fixtures/' + name + '.geojson', 'utf8'),
    );
    const source = fixture(
      id,
      collection.features.map((f: { properties: object }, row_index: number) => ({
        ...f,
        properties: { ...f.properties, row_index },
      })),
    );
    source.info.crs = CRSDefinitions.WGS84;
    return projectVectorDataset(source, CRSDefinitions.WebMercator, undefined, defaultDataAdapters);
  };
  const input = await project('observations', 'duckdb-spatial-aggregate-points');
  const mask = await project('areas', 'task-7-polygons');
  return {
    input,
    mask,
    options: {
      field: 'score',
      minimum: 5,
      distance: 1200,
      mask,
      maskLayerId: mask.id,
      layerId: input.id,
    },
  };
}

interface Sample {
  connections: number;
  active: number;
  ipcInput: number;
  ipcOutput: number;
  queries: number;
  sqlMs: number;
  ipcMs: number;
  firstOutputMs: number;
  started: number;
  peakHeap: number;
  peakRss: number;
  wasmCapacity: number;
  maxBatchBytes: number;
}

function sample(): Sample {
  return {
    connections: 0,
    active: 0,
    ipcInput: 0,
    ipcOutput: 0,
    queries: 0,
    sqlMs: 0,
    ipcMs: 0,
    firstOutputMs: 0,
    started: performance.now(),
    peakHeap: 0,
    peakRss: 0,
    wasmCapacity: 0,
    maxBatchBytes: 0,
  };
}

let counters = sample();
const shapeAudit: { baseline: Map<number, Uint8Array>; session: Map<number, Uint8Array> } = {
  baseline: new Map(),
  session: new Map(),
};
let measureGeometry = false;

function observe() {
  const memory = process.memoryUsage();
  counters.peakHeap = Math.max(counters.peakHeap, memory.heapUsed);
  counters.peakRss = Math.max(counters.peakRss, memory.rss);
}

async function openWasm(): Promise<DuckDbRuntime> {
  const require = createRequire(import.meta.url);
  const duckdb = await import('@duckdb/duckdb-wasm/blocking');
  const db = await duckdb.createDuckDB(
    {
      eh: {
        mainModule: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-eh.wasm'),
        mainWorker: '',
      },
      mvp: {
        mainModule: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm'),
        mainWorker: '',
      },
    },
    new duckdb.VoidLogger(),
    duckdb.NODE_RUNTIME,
  );
  await db.instantiate();
  function observeEngine(bytes: number) {
    observe();
    const module = db.mod;
    if (!('HEAPU8' in module) || !ArrayBuffer.isView(module.HEAPU8))
      throw new Error('DuckDB-Wasm did not expose a linear memory view');
    counters.wasmCapacity = Math.max(counters.wasmCapacity, module.HEAPU8.buffer.byteLength);
    counters.maxBatchBytes = Math.max(counters.maxBatchBytes, bytes);
  }
  const setup = db.connect();
  try {
    setup.query('INSTALL spatial; LOAD spatial;');
  } finally {
    setup.close();
  }
  return {
    async ensureSpatial() {},
    async connect() {
      const connection = db.connect();
      counters.connections++;
      counters.active++;
      return {
        async insertArrowTable(table, { name }) {
          const started = performance.now();
          const bytes = tableToIPC(table);
          counters.ipcInput += bytes.byteLength;
          observeEngine(bytes.byteLength);
          connection.insertArrowFromIPCStream(bytes, { name, create: true });
          counters.ipcMs += performance.now() - started;
        },
        async query(sql, signal) {
          signal?.throwIfAborted();
          const started = performance.now();
          if (measureGeometry && sql.includes(' AS coverage FROM buffered')) {
            sql = sql.replace(
              'ST_Area(shape) AS area FROM clipped',
              'ST_Area(shape) AS area, ST_AsWKB(shape) AS geometry FROM clipped',
            );
          }
          const resultBytes = (require('apache-arrow') as typeof import('apache-arrow')).tableToIPC(
            connection.query(sql),
          );
          const table = tableFromIPC(resultBytes);
          if (
            measureGeometry &&
            sql.includes('ST_Intersection') &&
            table.getChild('geometry') &&
            table.getChild('row_index')
          ) {
            const rows = sql.includes(' AS coverage FROM buffered')
              ? shapeAudit.session
              : shapeAudit.baseline;
            for (let i = 0; i < table.numRows; i++) {
              const data: unknown = table.getChild('geometry')?.get(i);
              if (data instanceof Uint8Array)
                rows.set(Number(table.getChild('row_index')?.get(i)), data.slice());
            }
          }
          if (process.env.EMAP_SQL_LOG)
            console.log(
              sql.slice(0, 190),
              table.schema.fields.map((f) => [f.name, String(f.type)]),
              table.numRows,
            );
          counters.sqlMs += performance.now() - started;
          if (!sql.startsWith('DROP')) {
            counters.queries++;
            counters.firstOutputMs ||= performance.now() - counters.started;
            counters.ipcOutput += resultBytes.byteLength;
          }
          observeEngine(resultBytes.byteLength);
          return table;
        },
        async close() {
          connection.close();
          counters.active--;
        },
      };
    },
    async close() {
      await (db as { terminate?: () => Promise<void> }).terminate?.();
    },
  };
}

async function prepareWorkspace(
  runtime: DuckDbRuntime,
  { input, mask, options }: ReturnType<typeof observations>,
) {
  const [{ createWorkspace }, { analysisPreset }, { duckDbPlugin }, { layerToGeoJSON }] =
    await Promise.all([
      import('../../../src'),
      import('../../../src/runtime/plugins/analysis'),
      import('../../../src/integrations/duckdb'),
      import('../../../src/engine/data/geojson'),
    ]);
  const workspace = await createWorkspace({ preset: analysisPreset, crs: 'EPSG:3857' });
  const provider = workspace.use(duckDbPlugin({ runtime }));
  try {
    await provider.ready;
    for (const dataset of [input, mask]) {
      await workspace.addSource(dataset.id, {
        type: 'vector',
        data: layerToGeoJSON(dataset.layers[0]!, dataset.arcs),
        crs: CRSDefinitions.WebMercator,
      });
    }
    const ref = (sourceId: string) => ({
      sourceId,
      dataLayerId: workspace.getSource(sourceId)!.getLayers()[0]!.id,
    });
    const { field, minimum, distance } = options;
    const request = {
      id: 'analysis.buffer-summary',
      version: 1,
      input: {
        layer: ref(input.id),
        mask: ref(mask.id),
        field,
        minimum,
        distance,
        backend: 'duckdb',
      },
    };
    const ops = workspace.services.require('operations');

    return { workspace, provider, request, ops };
  } catch (error) {
    await workspace.dispose();
    throw error;
  }
}

async function checkShapes(runtime: DuckDbRuntime) {
  const reader = await runtime.connect();
  try {
    for (const [index, wkb] of shapeAudit.session) {
      const reference = shapeAudit.baseline.get(index)!;
      const geometry = (bytes: Uint8Array) =>
        "ST_GeomFromWKB(from_hex('" + Buffer.from(bytes).toString('hex') + "'))";
      const comparison = await reader.query(
        'SELECT ST_Equals(' +
          geometry(wkb) +
          ',' +
          geometry(reference) +
          ') AS same, ST_IsValid(' +
          geometry(wkb) +
          ') AS valid',
      );
      expect(comparison.getChild('valid')!.get(0)).toBe(true);
      expect(comparison.getChild('same')!.get(0)).toEqual(true);
    }
  } finally {
    await reader.close?.();
    shapeAudit.baseline.clear();
    shapeAudit.session.clear();
  }
}

// f47372d reuses raw WKB from the preceding operation at these two boundaries.
// The installed spatial extension requires explicit GEOMETRY arguments there.
function archiveRuntime(runtime: DuckDbRuntime): DuckDbRuntime {
  return {
    ensureSpatial: () => runtime.ensureSpatial(),
    async connect() {
      const connection = await runtime.connect();
      return {
        ...connection,
        query(sql, signal) {
          const converted = sql
            .replace('ST_Union_Agg(m."geometry")', 'ST_Union_Agg(ST_GeomFromWKB(m."geometry"))')
            .replace('ST_Area("geometry")', 'ST_Area(ST_GeomFromWKB("geometry"))');
          return connection.query(converted, signal);
        },
      };
    },
  };
}

interface AreaRow {
  row_index: number;
  area: number;
}

interface ArchivedSource {
  setDataset(data: MapshaperDataset, notify: boolean): void;
  getDataset(): MapshaperDataset;
}

async function prepareArchive(
  path: string,
  runtime: DuckDbRuntime,
  { input, mask, options }: ReturnType<typeof observations>,
) {
  const sdk: {
    attributeFilter: typeof attributeFilter;
    buffer: typeof buffer;
    dissolve: typeof dissolve;
    intersect: typeof intersect;
    area: typeof area;
  } = await import(/* @vite-ignore */ path + '/src/integrations/duckdb/index.ts');
  const {
    getDefaultMapshaperAdapter,
  }: typeof import('../../../src/integrations/mapshaper/adapter') = await import(
    /* @vite-ignore */ path + '/src/integrations/mapshaper/adapter.ts'
  );
  const { TopologySource }: { TopologySource: new (id: string) => ArchivedSource } = await import(
    /* @vite-ignore */ path + '/src/engine/map/topology-source.ts'
  );
  const sources = [input, mask].map((dataset) => {
    const native = toMapshaperDataset(dataset);
    native.info = countsInfo();
    const source = new TopologySource(dataset.id);
    source.setDataset(native, false);
    return source;
  });
  return async () => {
    const filtered = await sdk.attributeFilter(
      sources[0]!.getDataset(),
      { sql: 'SELECT * FROM input WHERE score >= 5' },
      runtime,
    );
    const buffered = await sdk.buffer(filtered, { distance: options.distance }, runtime);
    const coverage = await sdk.dissolve(buffered, {}, runtime);
    const clipped = await sdk.intersect(sources[1]!.getDataset(), coverage, {}, runtime);
    const measured = await sdk.area(clipped, { outputColumn: 'calculated_area' }, runtime);
    const records = measured.layers[0]!.data!.getRecords!().map((row) => ({
      row_index: row.row_index,
      area: row.calculated_area,
    }));
    const target = new TopologySource('coverage');
    target.setDataset(
      {
        layers: [
          {
            name: 'Coverage area',
            shapes: null,
            data: getDefaultMapshaperAdapter().createDataTable(records),
          },
        ],
        info: measured.info,
      },
      false,
    );
    return target.getDataset().layers[0]!.data!.getRecords!().map((row) => ({
      row_index: Number(row.row_index),
      area: Number(row.area),
    }));
  };
}

function summarize(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const n = sorted.length;
  const middle = Math.floor(n / 2);
  return {
    min: sorted[0],
    p50: (sorted[middle]! + sorted[n - middle - 1]!) / 2,
    p95: sorted[Math.ceil(0.95 * n) - 1],
    max: sorted[n - 1],
  };
}
const spatial = process.env.DUCKDB_WASM_INTEGRATION === '1' ? describe : describe.skip;
spatial('five spatial operations on actual DuckDB-Wasm', () => {
  let runtime: DuckDbRuntime;
  beforeAll(async () => {
    runtime = await openWasm();
  }, 90000);
  afterAll(async () => {
    await runtime?.close?.();
  });

  it('round trips shared signed paths through a native table, a DuckDB column projection and a fresh native reader', async () => {
    const input: VectorDataset = {
      kind: 'vector',
      id: 'network',
      name: 'Network',
      info: { crs: CRSDefinitions.WebMercator },
      arcs: createArcCollection(
        Uint32Array.of(3, 2),
        Float64Array.of(0, 1, 2, 2, 3),
        Float64Array.of(0, 0, 1, 1, 1),
      ),
      layers: [
        {
          id: 'edges',
          sourceId: 'network',
          name: 'edges',
          geometry_type: 'polyline',
          layout: 'XY',
          featureIds: [1, '1', 'empty'],
          shapes: {
            featureOffsets: Uint32Array.of(0, 1, 2, 2),
            partOffsets: Uint32Array.of(0, 2, 4),
            arcIds: Int32Array.of(0, 1, ~1, ~0),
          },
          data: createDataTable([
            { key: 1, units: 9007199254740993n },
            { key: '1', units: 0n },
            { key: 'empty', units: null },
          ]),
        },
      ],
    };
    const native = toMapshaperDataset(input);
    expect(native.layers[0]!.shapes).toEqual([[[0, 1]], [[~1, ~0]], null]);
    const decoded = fromMapshaperDataset(native, {
      sourceId: 'network',
      layerId: 'edges',
      name: 'edges',
      idField: 'key',
    });
    const frames = datasetPages({ ...input, ...decoded }, 'network/1', 65536);
    const first = readDatasetPages(frames, 'network/1');
    const layer = first.layers[0]!;
    expect(layer.featureIds).toEqual([1, '1', 'empty']);
    const [batch] = projectFields(layer, ['units'], { snapshot: 'network/1', limit: 3 });
    expect(batch).not.toHaveProperty('shapes');
    expect(batch).not.toHaveProperty('arcs');
    const values = batch!.rows.map(({ units }) => {
      if (units !== null && typeof units !== 'bigint') throw new Error('lost int64 precision');
      return units;
    });
    const table = new Table({
      ordinal: vectorFromArray(
        values.map((_, i) => i),
        new Int32(),
      ),
      units: vectorFromArray(values, new Int64()),
    });
    counters = sample();
    const connection = await runtime.connect();
    try {
      await connection.insertArrowTable(table, { name: 'emap_units' });
      const result = await connection.query(
        'SELECT ordinal, units + 1::BIGINT AS next_units FROM emap_units ORDER BY ordinal DESC',
      );
      const byId = new Map<string | number, bigint | null>();
      for (let row = 0; row < result.numRows; row++) {
        const ordinal: unknown = result.getChild('ordinal')!.get(row);
        const value: unknown = result.getChild('next_units')!.get(row);
        if (typeof ordinal !== 'number' || (value !== null && typeof value !== 'bigint'))
          throw new Error('unexpected result schema');
        byId.set(batch!.ids[ordinal]!, value);
      }
      expect(byId).toEqual(
        new Map<string | number, bigint | null>([
          ['empty', null],
          ['1', 1n],
          [1, 9007199254740994n],
        ]),
      );
      layer.data = createDataTable(
        Array.from(layer.featureIds, (key) => ({ key, units: byId.get(key) })),
      );
    } finally {
      try {
        await connection.query('DROP TABLE IF EXISTS emap_units');
      } finally {
        await connection.close?.();
      }
    }
    const second = readDatasetPages(datasetPages(first, 'network/2', 65536), 'network/2');
    expect(second.info.crs).toEqual(input.info.crs);
    expect(second.arcs).toEqual(input.arcs);
    expect(second.layers[0]!.shapes).toEqual(input.layers[0]!.shapes);
    expect(second.layers[0]!.featureIds).toEqual(input.layers[0]!.featureIds);
    const restored = toMapshaperDataset(second);
    expect(restored.layers[0]!.shapes).toEqual(native.layers[0]!.shapes);
    expect(restored.layers[0]!.data!.getRecords!()).toEqual([
      { key: 1, units: 9007199254740994n },
      { key: '1', units: 1n },
      { key: 'empty', units: null },
    ]);
    expect(native.layers[0]!.data!.getRecords!()[0]?.units).toBe(9007199254740993n);
    expect(counters.active).toBe(0);
    expect(counters.ipcInput).toBeGreaterThan(0);
    console.log(
      'native SQL projection',
      JSON.stringify({ ...counters, pages: frames.reduce((n, p) => n + p.byteLength, 0) }),
    );
  });

  it('matches native Mapshaper and DuckDB across a detached native snapshot, inclusive edges, empty rows and mixed stable IDs', async () => {
    const input = fixture(
      'sites',
      [null, [-1, 2], [1, 2], [3, 4], [4, 1]].map((coordinates, i) => ({
        type: 'Feature',
        id: i,
        properties: {},
        geometry: coordinates && { type: 'Point', coordinates },
      })),
    );
    input.layers[0]!.featureIds = ['empty', 1, '1', '3', 'outside'];
    const pages = datasetPages(input, 'sites/3', 65536);
    const native = readDatasetPages(pages, 'sites/3');
    expect(native.info.crs).toEqual(input.info.crs);
    const memory = new ComputeMemory(4 * 1024 ** 2);
    const registry = new ComputeRegistry(memory);
    const removeA = registry.register(mapshaperRangeBackend);
    const removeB = registry.register(createDuckDbBackend(async () => runtime, memory));
    counters = sample();
    for (const [bounds, ids] of [
      [
        [-1, 2, 3, 4],
        [1, '1', '3'],
      ],
      [[1, 2, 1, 2], ['1']],
      [[9, 9, 10, 10], []],
    ] as const) {
      const request = {
        operation: 'range',
        version: 1,
        input: native,
        layerId: 'sites',
        params: { bounds },
      };
      for (const backend of ['mapshaper', 'duckdb']) {
        expect(registry.plan({ ...request, backend })).toMatchObject({
          backend,
          precision: 'exact',
          topology: 'preserve',
        });
        expect(await registry.run({ ...request, backend })).toEqual({ kind: 'ids', ids });
        expect(memory.stats.used).toBe(0);
        expect(counters.active).toBe(0);
      }
      expect(() => registry.plan({ ...request, backend: 'duckdb', topology: 'rebuild' })).toThrow(
        'topology',
      );
      expect(() => registry.plan({ ...request, backend: 'mapshaper', location: 'worker' })).toThrow(
        'location',
      );
    }
    const tiny = new ComputeMemory(128);
    let loaded = false;
    const limited = new ComputeRegistry();
    const unregister = limited.register(
      createDuckDbBackend(async () => {
        loaded = true;
        return runtime;
      }, tiny),
    );
    await expect(
      limited.run({
        operation: 'range',
        version: 1,
        input: native,
        layerId: 'sites',
        params: { bounds: [0, 0, 1, 1] },
      }),
    ).rejects.toThrow();
    expect(loaded).toBe(false);
    unregister();
    removeB();
    removeA();
    expect(counters.wasmCapacity).toBeGreaterThan(0);
    expect(counters.maxBatchBytes).toBeGreaterThan(0);
    expect(memory.stats.peak).toBeGreaterThan(0);
    console.log('duckdb real range', JSON.stringify({ ...counters, workspace: memory.stats }));
  });
  it('retains a real caller-owned table when Arrow registration fails and releases concurrent connections', async () => {
    const { runPipeline } = await import('../../../src/integrations/duckdb/core/pipeline');
    const connection = await runtime.connect();
    let ownedByHost = '';
    const host: DuckDbRuntime = {
      ensureSpatial: () => runtime.ensureSpatial(),
      connect: async () => ({
        insertArrowTable: async (table, { name }) => {
          ownedByHost = name;
          await connection.query('CREATE TABLE "' + name + '" AS SELECT 912 AS row_value');
          await connection.insertArrowTable(table, { name });
        },
        query: (sql, signal) => connection.query(sql, signal),
        close: async () => {},
      }),
    };
    try {
      await expect(
        runPipeline({
          label: 'conflict',
          runtime: host,
          inputs: [
            { prefix: 'observations', table: makeTable({ row_value: new Float64Array([11]) }) },
          ],
          buildSql: () => '',
        }),
      ).rejects.toMatchObject({ kind: 'query-failed' });
      const rows = await connection.query('SELECT * FROM "' + ownedByHost + '"');
      expect(rows.getChild('row_value')!.get(0)).toBe(912);
    } finally {
      if (ownedByHost) await connection.query('DROP TABLE IF EXISTS "' + ownedByHost + '"');
      await connection.close?.();
    }
    const { input } = observations(13);
    const results = await Promise.all(
      [4, 7].map((value) =>
        runDuckDbTool(runtime, 'attributeFilter', {
          inputs: { input },
          params: { sql: 'SELECT * FROM input WHERE score >= ' + value },
        }),
      ),
    );
    expect(results.map((dataset) => dataset.layers[0]!.featureIds.length)).toEqual([7, 4]);
    expect(counters.active).toBe(0);
  }, 60000);

  it('runs filtering and projected buffer via native tool inputs without touching the original', async () => {
    const { input } = observations(14);
    const filtered = await runDuckDbTool(runtime, 'attributeFilter', {
      inputs: { input },
      params: { sql: 'SELECT * FROM input WHERE score >= 5' },
    });
    expect(filtered.layers[0]!.featureIds).toHaveLength(6);
    expect(filtered.info.crs).toMatchObject({ coordinateSystem: 'EPSG:3857' });
    const coverage = await runDuckDbTool(runtime, 'buffer', {
      inputs: { input: filtered },
      params: { distance: 2 },
    });
    expect(coverage.layers[0]?.geometry_type).toBe('polygon');
    expect(coverage.arcs!.xx.length).toBeGreaterThan(30);
    expect(input.layers[0]!.featureIds).toHaveLength(14);
    expect(input.layers[0]!.geometry_type).toBe('point');
    await expect(
      runDuckDbTool(runtime, 'buffer', {
        inputs: { input: filtered },
        params: { distance: 2 },
        signal: AbortSignal.abort(),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('isolates native SQL and overlay results, including input order, failure and cancellation', async () => {
    const { input, mask } = observations(14);
    const points = input.layers[0]!;
    const untouched = structuredClone(points.shapes);
    const projected = await runDuckDbTool(runtime, 'reproject', {
      inputs: { input },
      params: { targetCrs: 'EPSG:4326' },
    });
    expect(projected.info.crs?.coordinateSystem).toEqual('EPSG:4326');
    const output = await runDuckDbTool(runtime, 'intersect', { inputs: { mask, input } });
    expect(output.layers[0]!.geometry_type).toBe('point');
    expect(output.layers[0]!.featureIds.length).toBeGreaterThan(0);
    expect(output.info.crs?.coordinateSystem).toEqual('EPSG:3857');
    await expect(
      runDuckDbTool(runtime, 'attributeFilter', {
        inputs: { input },
        params: { sql: 'SELECT * FROM missing' },
      }),
    ).rejects.toBeDefined();
    await expect(runDuckDbTool(runtime, 'intersect', { inputs: { input } })).rejects.toMatchObject({
      kind: 'validation',
    });
    await expect(
      runDuckDbTool(runtime, 'intersect', { inputs: { mask, input, other: mask } }),
    ).rejects.toThrow('Unknown input');
    await expect(
      runDuckDbTool(runtime, 'attributeFilter', {
        inputs: { input },
        params: { sql: 'SELECT * FROM input WHERE score > 42' },
      }),
    ).resolves.toMatchObject({ layers: [{ featureIds: [] }] });
    expect(points.shapes).toEqual(untouched);
  }, 60000);
  it('preserves fractional coordinates and areas across projected mask boundaries', async () => {
    const sites = Array.from({ length: 103 }, (_, i) => [
      ((i * 127.31327) % 635) - 24,
      ((i * 29.77711) % 155) - 5,
    ]);
    const { input, options } = observations(sites.length, sites);
    let compared = false;
    const direct: DuckDbRuntime = {
      ensureSpatial: () => runtime.ensureSpatial(),
      async connect() {
        const conn = await runtime.connect();
        return {
          ...conn,
          query(sql, signal) {
            const reference = sql.replace(
              'ST_Translate(ST_Buffer(ST_Point(0,0), 9),x,y)',
              'ST_Buffer(ST_Point(x,y), 9)',
            );
            if (reference !== sql) compared = true;
            return conn.query(reference, signal);
          },
        };
      },
    };
    measureGeometry = true;
    try {
      const expected = await runDuckDbAnalysis(direct, input, options);
      for (const [index, wkb] of shapeAudit.session) shapeAudit.baseline.set(index, wkb);
      shapeAudit.session.clear();
      expect(compared).toBe(true);
      const actual = await runDuckDbAnalysis(runtime, input, options);
      const layer = actual.dataset.layers[0]!;
      expect(layer.featureIds).toEqual(expected.dataset.layers[0]!.featureIds);
      expect(layer.data!.getRecords()).toEqual(expected.dataset.layers[0]!.data!.getRecords());
      expect(shapeAudit.session.size).toBe(layer.featureIds.length);
      for (const [id, wkb] of shapeAudit.session) {
        expect(Buffer.from(wkb).equals(Buffer.from(shapeAudit.baseline.get(id)!))).toBe(true);
      }
      await checkShapes(runtime);
    } finally {
      measureGeometry = false;
      shapeAudit.baseline.clear();
      shapeAudit.session.clear();
    }
  });

  it('handles radii below projected coordinate precision and rejects unsupported observations', async () => {
    const { input, options } = observations(1, [[32.375, 42.25]]);
    const tiny = await runDuckDbAnalysis(runtime, input, {
      ...options,
      minimum: 0,
      distance: 1e-18,
    });
    expect(tiny.dataset.layers[0]!.featureIds).toHaveLength(0);
    for (const distance of [0, -1, Number.NaN, Infinity])
      await expect(runDuckDbAnalysis(runtime, input, { ...options, distance })).rejects.toThrow(
        'positive distance',
      );
    const layer = input.layers[0]!;
    if (layer.geometry_type !== 'point') throw Error('Expected point source');
    const sites = layer.shapes;
    for (const layout of ['XYZ', 'XYM'] as const)
      await expect(
        runDuckDbAnalysis(runtime, { ...input, layers: [{ ...layer, layout }] }, options),
      ).rejects.toThrow('Only XY');
    sites.featureOffsets[1] = 0;
    await expect(runDuckDbAnalysis(runtime, input, options)).rejects.toThrow('exactly one point');
    sites.featureOffsets[1] = 1;
    sites.xx[0] = Number.NaN;
    await expect(runDuckDbAnalysis(runtime, input, options)).rejects.toThrow(
      'finite point coordinates',
    );
    expect(counters.active).toBe(0);
  });

  it('keeps zero-area boundary contacts and omits empty intersections', async () => {
    const { input, options } = observations(1);
    const first = input.layers[0]!;
    if (first.geometry_type !== 'point') throw Error('Expected point source');
    first.shapes.xx[0] = -options.distance;
    first.shapes.yy[0] = 30;
    const tangent = await runDuckDbAnalysis(runtime, input, { ...options, minimum: 0 });
    const result = tangent.dataset.layers[0]!;
    expect([...result.featureIds]).toEqual([options.mask.layers[0]!.featureIds[0]]);
    expect(result.data!.getRecords()).toEqual([{ area: 0 }]);
    const empty = await runDuckDbAnalysis(runtime, input, options);
    expect(empty.dataset.layers[0]!.featureIds).toHaveLength(0);
    const mask = fixture('nullable', [
      { type: 'Feature', properties: {}, geometry: null },
      {
        type: 'Feature',
        properties: {},
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [0, 0],
              [0, 60],
              [60, 60],
              [60, 0],
              [0, 0],
            ],
          ],
        },
      },
    ]);
    const nullable = await runDuckDbAnalysis(runtime, input, {
      ...options,
      mask,
      maskLayerId: mask.id,
      minimum: 0,
    });
    expect([...nullable.dataset.layers[0]!.featureIds]).toEqual([mask.layers[0]!.featureIds[1]]);
    expect(counters.active).toBe(0);
  });

  it.each(['examples', 'grid'])(
    'checks coverage against five separate tool invocations (%s)',
    async (sampleName) => {
      const { input, mask, options } =
        sampleName === 'examples'
          ? await sampleFiles()
          : observations(Number(process.env.EMAP_COMPUTE_ROWS ?? 512));
      const results = [];
      const signatures = [];
      const trials = Number(process.env.EMAP_COMPUTE_TRIALS ?? 1);
      for (let i = 0; i <= trials; i++) {
        let expected: unknown;
        let actual: unknown;
        for (const name of i % 2 !== 0 ? ['tools', 'session'] : ['session', 'tools']) {
          counters = sample();
          measureGeometry = i === 0;
          if (name === 'tools') {
            const sites = toMapshaperDataset(input);
            const counties = toMapshaperDataset(mask);
            sites.info = countsInfo();
            counties.info = countsInfo();
            const filtered = await attributeFilter(
              sites,
              { sql: 'SELECT * FROM input WHERE score >= 5' },
              runtime,
            );
            const buffered = await buffer(filtered, { distance: options.distance }, runtime);
            const coverage = await dissolve(buffered, {}, runtime);
            const clipped = await intersect(counties, coverage, {}, runtime);
            const measured = await area(clipped, { outputColumn: 'calculated_area' }, runtime);
            expected = measured.layers[0]!.data!.getRecords!()
              .map((row) => [row.row_index, row.calculated_area])
              .sort((a, b) => Number(a[0]) - Number(b[0]));
          } else {
            const { dataset } = await runDuckDbAnalysis(runtime, input, options);

            const layer = dataset.layers[0]!;
            actual = layer
              .data!.getRecords()
              .map((row, j) => [
                Array.from(mask.layers[0]!.featureIds as readonly (string | number)[]).indexOf(
                  layer.featureIds[j]!,
                ),
                row.area,
              ]);
          }
          const elapsed = performance.now() - counters.started;
          const rows = name === 'session' ? actual : expected;
          if (i === 1) signatures.push({ name, rows });
          expect(counters.active).toBe(0);
          expect(counters.connections).toBe(name === 'session' ? 1 : 5);
          if (i) results.push({ name, elapsed, ...counters });
        }
        if (i === 0) {
          measureGeometry = false;
          expect(shapeAudit.session.size).toEqual((actual as unknown[]).length);
          expect(shapeAudit.baseline.size).toEqual(shapeAudit.session.size);
          await checkShapes(runtime);
        }
        expect(expected).toBeInstanceOf(Array);
        expect((expected as number[][]).length).toBeGreaterThan(0);
        expect(actual).toEqual(
          (expected as number[][]).map(([id, value]) => [id, expect.closeTo(value, 6)]),
        );
      }
      console.log(
        'real DuckDB-Wasm',
        JSON.stringify({ rows: input.layers[0]!.featureIds.length, signatures, results }),
      );
    },
    180000,
  );

  // EMAP_COMPUTE_BASELINE must point to an absolute f47372d checkout with dependencies.
  // DUCKDB_WASM_INTEGRATION=1 EMAP_COMPUTE_BASELINE=/path/to/f47372d pnpm exec vitest run --reporter=verbose test/integration/compute/spatial.test.ts -t 'five-step publication'
  it.runIf(process.env.EMAP_COMPUTE_BASELINE).each(['examples', 'grid', 'sparse'])(
    'five-step publication against f47372d (%s)',
    async (sampleName) => {
      const archive = process.env.EMAP_COMPUTE_BASELINE!;
      const trials = Number(process.env.EMAP_COMPUTE_TRIALS ?? 21);
      const size = Number(process.env.EMAP_COMPUTE_ROWS ?? 1024);
      if (!Number.isSafeInteger(trials) || trials < 1 || !Number.isSafeInteger(size) || size < 1)
        throw Error('Expected positive integer trials and rows');
      const fixtureData = sampleName === 'examples' ? await sampleFiles() : observations(size);
      if (sampleName === 'sparse') fixtureData.options.distance = 0.9;
      const { input, mask } = fixtureData;
      const ids = [...mask.layers[0]!.featureIds];
      const samples = [];
      const archiveDb = archiveRuntime(runtime);
      for (let i = 0; i <= trials; i++) {
        const runArchive = await prepareArchive(archive, archiveDb, fixtureData);
        const { workspace, provider, request, ops } = await prepareWorkspace(runtime, fixtureData);
        const runWorkspace = async () => {
          const result = await ops.submit(request).result;
          if (!result || typeof result !== 'object' || !('layer' in result))
            throw Error('Workspace publication failed');
          const layer = result.layer as { sourceId: string; dataLayerId: string };
          const page = workspace.features.page(layer, { limit: 100 });
          return page.items.map(({ feature }) => ({
            row_index: ids.indexOf(feature.featureId),
            area: Number(workspace.getProperties(feature)?.area),
          }));
        };
        const routes = { archive: runArchive, workspace: runWorkspace };
        const order: Array<keyof typeof routes> =
          i % 2 ? ['archive', 'workspace'] : ['workspace', 'archive'];
        const pair: Record<keyof typeof routes, AreaRow[]> = { archive: [], workspace: [] };
        try {
          measureGeometry = i === 0;
          for (const route of order) {
            counters = sample();
            const rows = await routes[route]();
            const elapsed = performance.now() - counters.started;
            observe();
            expect(counters.active).toBe(0);
            expect(counters.connections).toBe(route === 'workspace' ? 1 : 5);
            expect(counters.queries).toBe(counters.connections);
            pair[route] = rows.sort((a, b) => a.row_index - b.row_index);
            if (i) samples.push({ i, route, elapsed, ...counters, rows });
          }
          expect(pair.archive.length).toBeGreaterThan(0);
          for (const { row_index, area } of pair.archive) {
            expect(row_index).toBeGreaterThanOrEqual(0);
            expect(row_index).toBeLessThan(ids.length);
            expect(Number.isFinite(area)).toBe(true);
          }
          expect(pair.workspace).toEqual(
            pair.archive.map(({ row_index, area }) => ({
              row_index,
              area: expect.closeTo(area, 6),
            })),
          );
          if (!i) {
            expect(shapeAudit.session.size).toBe(pair.workspace.length);
            expect(shapeAudit.baseline.size).toBe(shapeAudit.session.size);
            await checkShapes(runtime);
          }
        } finally {
          measureGeometry = false;
          await provider.dispose();
          await workspace.dispose();
        }
      }
      const baseline = summarize(
        samples.filter((x) => x.route === 'archive').map((x) => x.elapsed),
      );
      const workspace = summarize(
        samples.filter((x) => x.route === 'workspace').map((x) => x.elapsed),
      );
      console.log(
        'five-step-summary',
        JSON.stringify({
          sampleName,
          rows: input.layers[0]!.featureIds.length,
          trials,
          baseline,
          workspace,
          reduction: 1 - workspace.p50 / baseline.p50,
        }),
      );
      console.log('five-step-samples', JSON.stringify(samples));
    },
    180000,
  );
  it('executes the public workspace route with a borrowed provider and publishes exactly once', async () => {
    const { input, mask, options } = observations(Number(process.env.EMAP_COMPUTE_ROWS ?? 512));
    const { workspace, provider, request, ops } = await prepareWorkspace(runtime, {
      input,
      mask,
      options,
    });
    try {
      const plan = await ops.plan(request);
      expect(plan.backend).toBe('duckdb');
      expect(plan.location).toBe('worker');
      const baseline = await runDuckDbAnalysis(runtime, input, options);
      const changes: unknown[] = [];
      workspace.on('commit', (change) => changes.push(change));
      counters = sample();
      const job = ops.submit(request);
      const published = await job.result;
      const elapsed = performance.now() - counters.started;
      expect(published).toMatchObject({ kind: 'published', receipt: { runId: job.id } });
      if (!published || typeof published !== 'object' || !('layer' in published))
        throw Error('Missing publication');
      const layer = published.layer as { sourceId: string; dataLayerId: string };
      expect(changes).toHaveLength(1);
      expect(counters.active).toBe(0);
      expect(counters.connections).toBe(1);
      const expected = baseline.dataset.layers[0]!;
      await provider.dispose();
      expect(workspace.features.describe(layer).count).toBe(expected.featureIds.length);
      for (let i = 0; i < expected.featureIds.length; i++) {
        const record = workspace.getProperties({ ...layer, featureId: expected.featureIds[i]! });
        expect(record?.area).toBeCloseTo(expected.data!.getRecordAt(i).area as number, 6);
      }
      await expect(ops.execute(request)).rejects.toThrow();
      expect(changes).toHaveLength(1);
      console.log('real workspace publish', JSON.stringify({ elapsed, run: job.id, ...counters }));
    } finally {
      await workspace.dispose();
    }
  });
  it('checks stable IDs, cancellation, replacement and private table cleanup', async () => {
    const { input, options } = observations(32);
    const registry = new ComputeRegistry();
    const remove = registry.register(createDuckDbBackend(async () => runtime));
    const query = {
      operation: 'range',
      version: 1,
      input,
      layerId: input.id,
      params: { bounds: [0, 0, 20, 0] },
    };
    expect(await registry.run(query)).toEqual({
      kind: 'ids',
      ids: Array.from(input.layers[0]!.featureIds as readonly (string | number)[]).slice(0, 3),
    });
    remove();
    expect(() => registry.plan(query)).toThrow('Unsupported');
    const abort = new AbortController();
    const result = runDuckDbAnalysis(runtime, input, { ...options, signal: abort.signal });
    abort.abort();
    await expect(result).rejects.toThrow();
    expect(counters.active).toBe(0);
    const reader = await runtime.connect();
    try {
      const tables = await reader.query(
        "SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'observations_%' OR table_name LIKE 'boundaries_%'",
      );
      expect(tables.numRows).toBe(0);
    } finally {
      await reader.close?.();
    }
  });
});

function countsInfo() {
  return { crs_string: 'EPSG:3857' };
}
