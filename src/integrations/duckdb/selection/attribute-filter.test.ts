import { tableFromArrays, tableToIPC, type Table } from 'apache-arrow';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import type { DuckDBBundles } from '@duckdb/duckdb-wasm/blocking';
import { datasetFromGeoJSON } from '../../../../test/utils/arrow';
import type { MapshaperDataset } from '../../../shared/types/mapshaper-types';
import { DuckDbOperationError } from '../errors';
import { attributeFilter } from './attribute-filter';
import type { DuckDbConnection, DuckDbRuntime } from '../runtime';

const POINTS_FC = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { name: 'alpha', population: 10, active: true },
      geometry: { type: 'Point', coordinates: [0, 0] },
    },
    {
      type: 'Feature',
      properties: { name: 'beta', population: 20, active: false },
      geometry: { type: 'Point', coordinates: [1, 1] },
    },
    {
      type: 'Feature',
      properties: { name: 'gamma', population: 30, active: true },
      geometry: { type: 'Point', coordinates: [2, 2] },
    },
  ],
};

type FakeRuntimeOptions = {
  closeError?: unknown;
  dropError?: unknown;
  queryError?: unknown;
};

class FakeConnection implements DuckDbConnection {
  readonly inserted: Array<{ table: Table; opts: { name: string } }> = [];
  readonly queries: string[] = [];
  closed = false;

  constructor(
    private readonly resultTable: Table,
    private readonly options: FakeRuntimeOptions = {},
  ) {}

  async insertArrowTable(table: Table, opts: { name: string }): Promise<void> {
    this.inserted.push({ table, opts });
  }

  async query(sql: string): Promise<Table> {
    this.queries.push(sql);
    if (sql.startsWith('DROP TABLE IF EXISTS') && this.options.dropError) {
      throw this.options.dropError;
    }
    if (!sql.startsWith('DROP TABLE IF EXISTS') && this.options.queryError) {
      throw this.options.queryError;
    }
    return this.resultTable;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.options.closeError) throw this.options.closeError;
  }
}

class FakeRuntime implements DuckDbRuntime {
  readonly connection: FakeConnection;
  ensureSpatialCalls = 0;

  constructor(resultTable: Table, options: FakeRuntimeOptions = {}) {
    this.connection = new FakeConnection(resultTable, options);
  }

  async connect(): Promise<DuckDbConnection> {
    return this.connection;
  }

  async ensureSpatial(): Promise<void> {
    this.ensureSpatialCalls += 1;
  }
}

async function pointDataset(): Promise<MapshaperDataset> {
  const dataset = await datasetFromGeoJSON(POINTS_FC);
  dataset.layers[0]!.name = 'places';
  dataset.info = { ...dataset.info, crs_string: 'EPSG:4326' };
  return dataset;
}

function resultTable(rowIds: unknown[], names: string[] = []): Table {
  return tableFromArrays({
    __emap_rowid: rowIds,
    name: names.length > 0 ? names : rowIds.map((rowId) => `row-${String(rowId)}`),
  });
}

function findFirstCoordinateArray(shape: unknown): number[] | undefined {
  if (
    Array.isArray(shape) &&
    shape.length >= 2 &&
    typeof shape[0] === 'number' &&
    typeof shape[1] === 'number'
  ) {
    return shape as number[];
  }
  if (Array.isArray(shape)) {
    for (const child of shape) {
      const found = findFirstCoordinateArray(child);
      if (found) return found;
    }
  }
  return undefined;
}

function firstCoordinateArray(shape: unknown): number[] {
  const found = findFirstCoordinateArray(shape);
  if (found) return found;
  throw new Error('Expected shape to contain coordinates');
}

async function expectDuckDbError(
  promise: Promise<unknown>,
  kind: DuckDbOperationError['kind'],
): Promise<DuckDbOperationError> {
  await expect(promise).rejects.toBeInstanceOf(DuckDbOperationError);
  try {
    await promise;
  } catch (err) {
    expect((err as DuckDbOperationError).kind).toBe(kind);
    return err as DuckDbOperationError;
  }
  throw new Error('Expected DuckDbOperationError');
}

describe('attributeFilter', () => {
  it('accepts the canonical positional ID of an unnamed layer', async () => {
    const dataset = await pointDataset();
    delete dataset.layers[0]!.name;
    const result = await attributeFilter(
      dataset,
      { inputLayer: 'layer-0', sql: 'SELECT * FROM input' },
      new FakeRuntime(resultTable([1])),
    );
    expect(result.layers[0]?.shapes).toEqual([dataset.layers[0]?.shapes?.[1]]);
  });
  it('runs a restricted SELECT and rebuilds geometry from source row ids', async () => {
    const dataset = await pointDataset();
    const runtime = new FakeRuntime(resultTable([2, 0], ['gamma', 'alpha']));

    const result = await attributeFilter(
      dataset,
      {
        outputLayer: 'top_places',
        sql: 'SELECT name FROM input ORDER BY population DESC LIMIT 2',
      },
      runtime,
    );

    const inputTableName = runtime.connection.inserted[0]!.opts.name;
    expect(runtime.ensureSpatialCalls).toBe(0);
    expect(runtime.connection.inserted).toHaveLength(1);
    expect(inputTableName).toMatch(/^emap_duckdb_query_input_[a-f0-9]{32}$/);
    expect(runtime.connection.queries[0]).toContain(`FROM "${inputTableName}" AS "input"`);
    expect(runtime.connection.queries[0]).toContain('"input"."__emap_rowid" AS "__emap_rowid"');
    expect(runtime.connection.queries.at(-1)).toBe(`DROP TABLE IF EXISTS "${inputTableName}"`);
    expect(runtime.connection.closed).toBe(true);

    expect(result.layers).toHaveLength(1);
    expect(result.layers[0]?.name).toBe('top_places');
    expect(result.layers[0]?.geometry_type).toBe('point');
    expect(result.layers[0]?.id).toBe(dataset.layers[0]?.id);
    expect(result.layers[0]?.data?.getRecords?.()).toEqual([{ name: 'gamma' }, { name: 'alpha' }]);
    expect(result.layers[0]?.shapes).toEqual([
      dataset.layers[0]?.shapes?.[2],
      dataset.layers[0]?.shapes?.[0],
    ]);
    expect(result.layers[0]?.shapes?.[0]).not.toBe(dataset.layers[0]?.shapes?.[2]);
    expect(result.info?.crs_string).toBe('EPSG:4326');
  });

  it('does not alias output shape coordinate arrays to the source dataset', async () => {
    const dataset = await pointDataset();
    const runtime = new FakeRuntime(resultTable([0], ['alpha']));
    const sourceCoord = firstCoordinateArray(dataset.layers[0]?.shapes?.[0]);
    const originalSourceX = sourceCoord[0];

    const result = await attributeFilter(
      dataset,
      { sql: 'SELECT name FROM input LIMIT 1' },
      runtime,
    );

    const resultCoord = firstCoordinateArray(result.layers[0]?.shapes?.[0]);
    resultCoord[0] = 99;

    expect(sourceCoord[0]).toBe(originalSourceX);
  });

  it('maps a null runtime to runtime-unavailable', async () => {
    const dataset = await pointDataset();

    await expectDuckDbError(
      attributeFilter(dataset, { sql: 'SELECT name FROM input' }, null),
      'runtime-unavailable',
    );
  });

  it('preserves indexed input read failures as conversion-failed before connecting', async () => {
    const dataset = await pointDataset();
    const layer = dataset.layers[0];
    if (!layer) throw new Error('Expected a point layer');
    const cause = new RangeError('Indexed attribute read failed');
    layer.data = {
      getRecordAt() {
        throw cause;
      },
    };
    const runtime = new FakeRuntime(resultTable([0]));
    const connect = vi.spyOn(runtime, 'connect');

    const error = await expectDuckDbError(
      attributeFilter(dataset, { sql: 'SELECT name FROM input' }, runtime),
      'conversion-failed',
    );

    expect(error.cause).toBe(cause);
    expect(connect).not.toHaveBeenCalled();
  });

  it('maps rejected SQL to validation and does not issue DuckDB queries', async () => {
    const dataset = await pointDataset();
    const runtime = new FakeRuntime(resultTable([0]));

    await expectDuckDbError(
      attributeFilter(dataset, { sql: 'SELECT geometry FROM input' }, runtime),
      'validation',
    );

    expect(runtime.ensureSpatialCalls).toBe(0);
    expect(runtime.connection.inserted).toHaveLength(0);
    expect(runtime.connection.queries).toEqual([]);
    expect(runtime.connection.closed).toBe(false);
  });

  it('maps DuckDB query failures to query-failed and still closes', async () => {
    const dataset = await pointDataset();
    const runtime = new FakeRuntime(resultTable([0]), {
      queryError: new Error('boom'),
    });

    await expectDuckDbError(
      attributeFilter(dataset, { sql: 'SELECT name FROM input' }, runtime),
      'query-failed',
    );

    expect(runtime.connection.queries.at(-1)).toMatch(/^DROP TABLE IF EXISTS "/);
    expect(runtime.connection.closed).toBe(true);
  });

  it('keeps the primary query-failed error when cleanup close fails', async () => {
    const dataset = await pointDataset();
    const runtime = new FakeRuntime(resultTable([0]), {
      closeError: new Error('close failed'),
      queryError: new Error('query failed'),
    });

    const err = await expectDuckDbError(
      attributeFilter(dataset, { sql: 'SELECT name FROM input' }, runtime),
      'query-failed',
    );

    expect(err.message).toMatch(/query failed/i);
    expect(runtime.connection.closed).toBe(true);
  });

  it('maps cleanup DROP failures after a successful query to query-failed and still closes', async () => {
    const dataset = await pointDataset();
    const runtime = new FakeRuntime(resultTable([0], ['alpha']), {
      dropError: new Error('drop failed'),
    });

    const err = await expectDuckDbError(
      attributeFilter(dataset, { sql: 'SELECT name FROM input' }, runtime),
      'query-failed',
    );

    expect(err.message).toMatch(/cleanup failed/i);
    expect(runtime.connection.queries.at(-1)).toMatch(/^DROP TABLE IF EXISTS "/);
    expect(runtime.connection.closed).toBe(true);
  });

  it('maps invalid result row ids to conversion-failed', async () => {
    const dataset = await pointDataset();
    const runtime = new FakeRuntime(resultTable([99]));

    await expectDuckDbError(
      attributeFilter(dataset, { sql: 'SELECT name FROM input' }, runtime),
      'conversion-failed',
    );

    expect(runtime.connection.closed).toBe(true);
  });

  it.each(['bulk', 'indexed'] as const)(
    'preserves sparse %s attributes and uses a collision-free row id',
    async (reader) => {
      const dataset = await pointDataset();
      const layer = dataset.layers[0]!;
      const records = layer.data!.getRecords!();
      records.forEach((record, index) => {
        record.__emap_rowid = `source-${index}`;
      });
      Reflect.deleteProperty(records, '1');
      layer.data =
        reader === 'indexed' ? { getRecordAt: (id) => records[id] } : { getRecords: () => records };
      const runtime = new FakeRuntime(
        tableFromArrays({
          __emap_rowid_1: [2, 0],
          name: ['gamma', 'alpha'],
        }),
      );

      const result = await attributeFilter(
        dataset,
        { sql: 'SELECT name FROM input ORDER BY population DESC LIMIT 2' },
        runtime,
      );

      const fieldNames = runtime.connection.inserted[0]!.table.schema.fields.map(
        (field) => field.name,
      );
      expect(fieldNames).toContain('__emap_rowid');
      expect(fieldNames).toContain('__emap_rowid_1');
      expect(runtime.connection.inserted[0]!.table.getChild('name')?.toArray()).toEqual([
        'alpha',
        null,
        'gamma',
      ]);
      expect(runtime.connection.queries[0]).toContain(
        '"input"."__emap_rowid_1" AS "__emap_rowid_1"',
      );
      expect(result.layers[0]?.data?.getRecords?.()).toEqual([
        { name: 'gamma' },
        { name: 'alpha' },
      ]);
      expect(result.layers[0]?.shapes).toEqual([layer.shapes?.[2], layer.shapes?.[0]]);
    },
  );
});

const describeDuckDbIntegration =
  process.env.DUCKDB_WASM_INTEGRATION === '1' ? describe : describe.skip;

const POINT_FC = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { name: 'alpha', population: 100, active: false },
      geometry: { type: 'Point', coordinates: [0, 0] },
    },
    {
      type: 'Feature',
      properties: { name: 'beta', population: 200, active: true },
      geometry: { type: 'Point', coordinates: [1, 1] },
    },
    {
      type: 'Feature',
      properties: { name: 'gamma', population: 300, active: true },
      geometry: { type: 'Point', coordinates: [2, 2] },
    },
  ],
};

const require = createRequire(import.meta.url);
let runtime: DuckDbRuntime | undefined;

type BlockingDuckDbConnectionLike = {
  insertArrowFromIPCStream(buffer: Uint8Array, opts: { name: string; create?: boolean }): void;
  query(sql: string): Table;
  close(): void;
};

async function integrationPointDataset(): Promise<MapshaperDataset> {
  const dataset = await datasetFromGeoJSON(POINT_FC);
  dataset.info = { ...dataset.info, crs_string: 'EPSG:4326' };
  return dataset;
}

async function createBlockingDuckDbRuntime(): Promise<DuckDbRuntime> {
  const duckdb = await import('@duckdb/duckdb-wasm/blocking');
  const bundles = {
    mvp: {
      mainModule: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm'),
      mainWorker: '',
    },
    eh: {
      mainModule: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-eh.wasm'),
      mainWorker: '',
    },
  } satisfies DuckDBBundles;
  const db = await duckdb.createDuckDB(bundles, new duckdb.ConsoleLogger(), duckdb.NODE_RUNTIME);
  await db.instantiate();

  function wrapConnection(): DuckDbConnection {
    const conn = db.connect() as unknown as BlockingDuckDbConnectionLike;
    return {
      async insertArrowTable(table, opts) {
        conn.insertArrowFromIPCStream(tableToIPC(table, 'stream'), { ...opts, create: true });
      },
      async query(sql) {
        return conn.query(sql);
      },
      async close() {
        conn.close();
      },
    };
  }

  return {
    async connect() {
      return wrapConnection();
    },
    async ensureSpatial() {
      throw new Error('attributeFilter should not load the DuckDB spatial extension');
    },
    async registerFileBuffer(name, buffer) {
      const fileDb = db as {
        registerFileBuffer(name: string, buffer: Uint8Array): void;
      };
      fileDb.registerFileBuffer(name, buffer);
    },
    async dropFile(name) {
      const fileDb = db as { dropFile?: (name: string) => void };
      fileDb.dropFile?.(name);
    },
    async close() {
      await (db as { terminate?: () => Promise<unknown> }).terminate?.();
    },
  };
}

async function getIntegrationRuntime(): Promise<DuckDbRuntime> {
  runtime ??= await createBlockingDuckDbRuntime();
  return runtime;
}

afterAll(async () => {
  await runtime?.close?.();
  runtime = undefined;
});

describeDuckDbIntegration('DuckDB-Wasm attribute filter integration', () => {
  it('filters, projects, orders, and limits rows with the real DuckDB-Wasm runtime', async () => {
    const duckDbRuntime = await getIntegrationRuntime();
    const dataset = await integrationPointDataset();

    const result = await attributeFilter(
      dataset,
      {
        sql: 'SELECT name, population, active FROM input WHERE active = true ORDER BY population DESC LIMIT 1',
        outputLayer: 'top_active',
      },
      duckDbRuntime,
    );

    expect(result.layers[0]?.name).toBe('top_active');
    expect(result.layers[0]?.data?.getRecords?.()).toEqual([
      { name: 'gamma', population: 300, active: true },
    ]);
    expect(result.layers[0]?.shapes).toHaveLength(1);
    expect(result.info?.crs_string).toBe('EPSG:4326');
  }, 60_000);

  it('blocks unsafe SQL before DuckDB execution', async () => {
    const duckDbRuntime = await getIntegrationRuntime();
    const dataset = await integrationPointDataset();

    await expect(
      attributeFilter(dataset, { sql: 'DROP TABLE input', outputLayer: 'dropped' }, duckDbRuntime),
    ).rejects.toMatchObject({ kind: 'validation' });
  }, 60_000);
});
