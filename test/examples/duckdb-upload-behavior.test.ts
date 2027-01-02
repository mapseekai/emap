// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readVector, type VectorDataset } from '../../src/runtime/plugins/data/io';
import { parseCRS } from '../../src/domain/geo/crs/crs';
import { mountDuckDbWorkbench } from '../../packages/examples/src/duckdb-workbench';
import { mountDuckDbSpatialExample } from '../../packages/examples/src/duckdb-spatial-example';

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  load: vi.fn(),
  unload: vi.fn(),
  fit: vi.fn(),
  decode: vi.fn(),
  execute: vi.fn(),
  dispose: vi.fn(),
  getLayers: vi.fn(() => []),
  selection: vi.fn(),
  query: vi.fn(),
}));
vi.mock('@mapseekai/emap/duckdb', async (importOriginal) => {
  const sdk = await importOriginal<typeof import('@mapseekai/emap/duckdb')>();
  return {
    ...sdk,
    openDuckDbVectorQuery: mocks.open,
    runDuckDbTool: mocks.execute,
    DuckDbRuntimeScope: class {
      get = async () => ({});
      dispose = mocks.dispose;
    },
  };
});
vi.mock('../../packages/examples/src/example-runtime', () => ({
  loadExampleRuntime: () => ({
    readVector: mocks.decode,
    parseCRS,
    Emap: {
      create: async () => ({
        addControl: vi.fn(),
        getSource: () => undefined,
        setLayerVisibility: vi.fn(),
        getLayers: mocks.getLayers,
        selection: { set: mocks.selection },
        queryFeatures: mocks.query,
        getProperties: () => ({ name: 'Zone' }),
      }),
    },
    NavigationControl: class {},
  }),
  installExampleMapUi: vi.fn(),
  editorExamplePreset: vi.fn(),
  autoLoadExampleFixtures: vi.fn(),
  loadExampleVector: mocks.load,
  fitExampleSource: mocks.fit,
  unloadExampleSource: mocks.unload,
}));
vi.mock('../../packages/examples/src/renderer-choice', () => ({
  getExampleRenderer: () => 'canvas2d',
}));
function page(id: string) {
  const html = readFileSync('packages/examples/examples/' + id + '/index.html', 'utf8');
  document.body.innerHTML = new DOMParser().parseFromString(html, 'text/html').body.innerHTML;
  mocks.load.mockImplementation(async (_map: unknown, _id: string, vector: VectorDataset) => ({
    getLayers: () => vector.layers,
  }));
  mocks.decode.mockImplementation((file: File) => fixture(file.name));
}
async function fixture(name: string) {
  return readVector(
    {
      type: 'Feature',
      properties: { name, score: 3, sales: 4 },
      geometry: { type: 'Point', coordinates: [3, 4] },
    },
    { id: name, name, layerId: crypto.randomUUID(), sourceId: name },
  );
}
const button = () => document.querySelector<HTMLButtonElement>('#run')!;
const status = () => document.getElementById('status')!.textContent!;
function choose(id: string, name: string) {
  const input = document.getElementById(id) as HTMLInputElement;
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: [{ name, arrayBuffer: () => Promise.resolve(new ArrayBuffer(2)) }],
  });
  input.dispatchEvent(new Event('change'));
}
afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  document.body.replaceChildren();
  vi.resetAllMocks();
});
describe('native DuckDB uploads', () => {
  it.each(['session', 'direct'])(
    'queries a GeoParquet file twice in %s mode and releases all owned sessions',
    async (mode) => {
      const id = 'duckdb-geoparquet-query';
      page(id);
      const close = vi.fn();
      const query = vi.fn(async () => fixture('queried'));
      mocks.open.mockResolvedValue({ query, close });
      await mountDuckDbWorkbench(id);
      document.querySelector<HTMLSelectElement>('#entrypoint')!.value = mode;
      choose('file', 'input.parquet');
      await vi.waitFor(() => expect(button().disabled).toBe(false));
      for (let i = 1; i <= 2; i++) {
        button().click();
        await vi.waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(i));
      }
      expect(query).toHaveBeenCalledTimes(2);
      expect(mocks.open).toHaveBeenCalledTimes(mode === 'session' ? 1 : 2);
      expect(mocks.unload).toHaveBeenCalledTimes(1);
      choose('file', 'replacement.parquet');
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(mode === 'session' ? 1 : 2));
      window.dispatchEvent(new Event('pagehide'));
      await vi.waitFor(() => expect(mocks.dispose).toHaveBeenCalledOnce());
    },
  );
  it('gates publication on both inputs and passes the five aggregation definitions', async () => {
    const id = 'duckdb-spatial-aggregate-join';
    page(id);
    const waiting = Promise.withResolvers<VectorDataset>();
    mocks.decode.mockImplementationOnce(() => waiting.promise);
    mocks.execute.mockResolvedValue(await fixture('result'));
    await mountDuckDbWorkbench(id);
    choose('target-file', 'zones.geojson');
    choose('join-file', 'sales.geojson');
    await vi.waitFor(() => expect(mocks.fit).toHaveBeenCalledOnce());
    expect(button().disabled).toBe(true);
    waiting.resolve(await fixture('zones.geojson'));
    await vi.waitFor(() => expect(button().disabled).toBe(false));
    button().click();
    await vi.waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(3));
    const [, idUsed, options] = mocks.execute.mock.calls[0]!;
    expect(idUsed).toBe('spatialSummaryJoin');
    expect(options.params.aggregations.map((a: { operation: string }) => a.operation)).toEqual([
      'count',
      'sum',
      'avg',
      'min',
      'max',
    ]);
    expect(options.inputs.input.name).toBe('zones.geojson');
    expect(options.inputs.join.name).toBe('sales.geojson');
    expect(document.querySelector('#result-summary')!.textContent).toContain('sales');
  });
  it('discards older inputs and stale DuckDB results before registering layers', async () => {
    const id = 'duckdb-query';
    page(id);
    const input = Promise.withResolvers<VectorDataset>();
    mocks.decode.mockImplementationOnce(() => input.promise);
    const query = Promise.withResolvers<VectorDataset>();
    mocks.execute.mockImplementation(() => query.promise);
    await mountDuckDbWorkbench(id);
    choose('file', 'old.geojson');
    await vi.waitFor(() => expect(mocks.decode).toHaveBeenCalledOnce());
    choose('file', 'latest.geojson');
    await vi.waitFor(() => expect(button().disabled).toBe(false));
    input.resolve(await fixture('old'));
    button().click();
    await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce());
    expect(mocks.execute.mock.calls[0]![2].inputs.input.name).toBe('latest.geojson');
    choose('file', 'replacement.geojson');
    query.resolve(await fixture('stale'));
    await vi.waitFor(() => expect(status()).toContain('replacement.geojson'));
    expect(mocks.load.mock.calls.map((call) => call[2].name)).toEqual([
      'latest.geojson',
      'replacement.geojson',
    ]);
    expect(mocks.execute.mock.calls[0]![2].signal.aborted).toBe(true);
  });
  it('recovers each missing CRS separately and renders attributes through public feature references', async () => {
    const id = 'duckdb/relation/spatial-relations';
    page(id);
    mocks.decode.mockImplementation(async (file: File, { crs }) => {
      const data = await fixture(file.name);
      data.info.crs = crs;
      return data;
    });
    await mountDuckDbSpatialExample({ id, operation: 'intersects' });
    choose('file', 'zones.geojson');
    choose('mask-file', 'sales.geojson');
    const apply = document.getElementById('crs-recovery-apply') as HTMLButtonElement;
    const recovery = document.getElementById('crs-recovery-input') as HTMLInputElement;
    for (let i = 1; i <= 2; i++) {
      await vi.waitFor(() => expect(apply.disabled).toBe(false));
      recovery.value = 'EPSG:4326';
      apply.click();
      await vi.waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(i));
    }
    expect(button().disabled).toBe(false);
    const feature = { sourceId: 'zones', dataLayerId: 'a', featureId: 1 };
    mocks.query.mockReturnValue([{ kind: 'vector', feature }]);
    document.getElementById('map')!.click();
    expect(mocks.selection).toHaveBeenCalledWith([feature]);
    expect(document.getElementById('picked-attributes')!.textContent).toContain('Zone');
  });
});
