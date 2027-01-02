import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Worker } from 'node:worker_threads';
import { nodeEndpoint } from '@mapseekai/tasklane/node';
import { build } from 'esbuild';
import { standaloneRuntime } from '../../../src/integrations/tasklane/runtime';
import { createGeometryWorker } from '../../../src/runtime/plugins/analysis/geometry-operation';
import { defaultDataAdapters } from '../../../src/runtime/plugins/data/adapters';
import { expect, it } from 'vitest';
import { createGeometryOperations } from '../../../src/engine/operations/geoprocessing/catalog';
import { stageGeoJSON } from '../../../src/engine/data/geojson';
import { CRSDefinitions } from '../../../src/domain/geo/crs/crs';
import type { VectorDataset } from '../../../src/domain/data/dataset';
import { validateVectorDataset } from '../../../src/domain/data/validate';
import { pointBatch } from '../../fixtures/compute/geometry-reservation';

const definitions = createGeometryOperations(
  () => import('../../../src/integrations/mapshaper/geoprocessing/execute'),
  defaultDataAdapters,
);
function sample(): VectorDataset {
  const geometries = [0, 10].map((x) => ({
    type: 'Feature',
    geometry: {
      type: 'Polygon',
      coordinates: [
        [
          [x, 0],
          [x, 10],
          [x + 10, 10],
          [x + 10, 0],
          [x, 0],
        ],
      ],
    },
    properties: { name: 'a' },
  }));
  const { layers, arcs } = stageGeoJSON(
    { type: 'FeatureCollection', features: geometries },
    { sourceId: 'd', layerId: 'a', name: '<name, with commas>' },
  );
  return { kind: 'vector', name: 'test', id: 'd', info: {}, arcs, layers };
}
it.each([
  ['clean', {}, 'polygon'],
  ['mosaic', { noSnap: true }, 'polygon'],
  ['explode', {}, 'polygon'],
  ['dissolve', { field: 'name' }, 'polygon'],
  ['points', { mode: 'centroid' }, 'point'],
  ['lines', {}, 'polyline'],
  ['erase', { bbox: [0, -1, 2, 11] }, 'polygon'],
  ['snap', { interval: 0.01 }, 'polygon'],
] as const)(
  'runs the parsed %s operation on detached native input',
  async (id, params, expected) => {
    const input = sample();
    const operation = definitions.find((def) => def.id === 'geometry.' + id)!;
    const original = input.arcs!.xx.slice();
    const output = await operation.execute(input, 'a', operation.validate(params));
    validateVectorDataset(output);
    expect(output.layers[0]!.geometry_type).toBe(expected);
    expect(output.layers[0]!.featureIds.length).toBeGreaterThan(0);
    expect(input.arcs!.xx).toEqual(original);
  },
);

it('cuts a pair of overlapping native layers into one four-zone union', async () => {
  const source = sample();
  const mask = stageGeoJSON(
    {
      type: 'Feature',
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [5, 0],
            [5, 10],
            [15, 10],
            [15, 0],
            [5, 0],
          ],
        ],
      },
      properties: { district: 7 },
    },
    { sourceId: 'other', layerId: 'mask', name: 'Mask' },
  );
  const { buildVectorDataset } = await import('../../../src/engine/data/vector');
  const dataset = await buildVectorDataset({
    id: source.id,
    name: source.name,
    info: source.info,
    previous: source,
    staged: [mask],
    adapters: defaultDataAdapters,
  });
  const operation = definitions.find((def) => def.id === 'geometry.union')!;
  expect(() => operation.validate({})).toThrow();
  const result = await operation.execute(dataset, 'a', { maskLayerId: 'mask' });
  validateVectorDataset(result);
  expect(result.layers).toHaveLength(1);
  expect(result.layers[0]!.featureIds.length).toBe(4);
  expect(result.layers[0]!.data?.getRecords().filter((row) => row.district === 7)).toHaveLength(2);
  for (const [id, count] of [
    ['mosaic', 4],
    ['clip', 2],
    ['erase', 2],
  ] as const) {
    const op = definitions.find((def) => def.id === 'geometry.' + id)!;
    const computed = await op.execute(dataset, 'a', { maskLayerId: 'mask' });
    validateVectorDataset(computed);
    expect(computed.layers).toHaveLength(1);
    expect(computed.layers[0]!.featureIds).toHaveLength(count);
  }
});

it('executes a native mosaic and 50,000 points on a physical worker without detaching input', async () => {
  const root = mkdtempSync(join(tmpdir(), 'emap-geometry-worker-'));
  const outfile = join(root, 'worker.mjs');
  const workers: Worker[] = [];
  const runtime = standaloneRuntime(
    'mapshaper',
    () => {
      const worker = new Worker(outfile);
      workers.push(worker);
      return nodeEndpoint(worker);
    },
    1,
  );
  try {
    await build({
      entryPoints: ['test/fixtures/compute/geometry-worker.ts'],
      platform: 'node',
      format: 'esm',
      bundle: true,
      outfile,
      banner: {
        js: "import {createRequire} from 'node:module'; const load=createRequire(process.cwd()+'/package.json'); const require=createRequire(load.resolve('mapshaper'));",
      },
    });
    const commands = createGeometryOperations(
      async () => createGeometryWorker(runtime),
      defaultDataAdapters,
    );
    const mosaic = commands.find((op) => op.id === 'geometry.mosaic')!;
    const input = sample();
    const source = input.arcs!.xx.slice();
    const output = await mosaic.execute(input, 'a', { noSnap: true });
    validateVectorDataset(output);
    expect(output.layers[0]!.featureIds).toHaveLength(2);
    const buffer = commands.find((op) => op.id === 'geometry.buffer')!;
    const { layers } = stageGeoJSON(
      { type: 'Feature', geometry: { type: 'Point', coordinates: [100, 90] }, properties: {} },
      { sourceId: 'd', layerId: 'pt', name: 'station' },
    );
    const projected = await buffer.execute(
      {
        kind: 'vector',
        id: 'd',
        name: 'station',
        info: { crs: CRSDefinitions.WebMercator },
        layers,
      },
      'pt',
      { distance: 5, units: 'meters' },
    );
    validateVectorDataset(projected);
    expect(Math.min(...projected.arcs!.xx)).toBeCloseTo(95, 1);
    expect(Math.max(...projected.arcs!.yy)).toBeCloseTo(95, 1);
    await checkGeometryExtensions(commands);
    const points = pointBatch(50_000);
    const exploded = await createGeometryWorker(runtime).processGeometry(points, 'explode', {});
    expect(exploded.features).toHaveLength(50_000);
    expect(exploded.features.at(-1)).toMatchObject({
      geometry: { coordinates: [[4.9999, -4.9999]] },
      properties: { value: 49_999 },
    });
    expect(points.layers[0]!.featureIds.at(-1)).toBe(50_000);
    expect(workers).toHaveLength(1);
    const interrupted = new AbortController();
    const pending = mosaic.execute(input, 'a', {}, interrupted.signal);
    interrupted.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(input.arcs!.xx).toEqual(source);
    expect(runtime.stats.reserved.inputBytes).toBe(0);
  } finally {
    await runtime.dispose();
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);

async function checkGeometryExtensions(catalog: typeof definitions) {
  const run = async (id: string, input: VectorDataset, params: Record<string, unknown> = {}) => {
    const operation = catalog.find((op) => op.id === 'geometry.' + id);
    if (!operation) throw new Error('Missing ' + id);
    const xx = input.arcs?.xx.slice();
    const output = await operation.execute(input, 'a', params);
    validateVectorDataset(output);
    expect(input.arcs?.xx).toEqual(xx);
    expect(output.info.crs).toEqual(input.info.crs);
    return output.layers[0]!;
  };
  const box = (x: number, n: number) => ({
    type: 'Polygon',
    coordinates: [
      [
        [x, 0],
        [x, n],
        [x + n, n],
        [x + n, 0],
        [x, 0],
      ],
    ],
  });
  function data(geometries: unknown[], id = 'a') {
    return stageGeoJSON(
      {
        type: 'FeatureCollection',
        features: geometries.map((geometry, index) => ({
          type: 'Feature',
          properties: { [id]: index },
          geometry,
        })),
      },
      { sourceId: 'd', layerId: id, name: id },
    );
  }
  const fixture = (geometries: unknown[]): VectorDataset => ({
    kind: 'vector',
    id: 'd',
    name: 'Cities',
    info: { crs: CRSDefinitions.WebMercator },
    ...data(geometries),
  });
  const cities = fixture([box(0, 2), box(20, 9)]);
  for (const kind of ['filter-islands', 'filter-slivers']) {
    const filtered = await run(kind, cities, { minArea: 6, removeEmpty: true });
    expect(filtered.featureIds).toHaveLength(1);
    expect(filtered.data?.getRecordAt(0)).toMatchObject({ a: 1 });
  }
  const kept = await run('filter-islands', cities, { minArea: 6 });
  expect(kept.featureIds).toHaveLength(2);
  expect(kept.data?.getRecordAt(0)).toMatchObject({ a: 0 });
  if (kept.geometry_type !== 'polygon') throw Error('Expected polygon');
  expect(kept.shapes.featureOffsets[1]).toBe(0);
  const empty = await run('filter-islands', cities, { minVertices: 5, removeEmpty: true });
  expect(empty.geometry_type).toBe('polygon');
  expect(empty.featureIds).toHaveLength(0);
  const stations = fixture([
    { type: 'Point', coordinates: [0, 0] },
    { type: 'Point', coordinates: [4, 5] },
  ]);
  const transformed = await run('affine', stations, {
    shift: [2, 1],
    rotate: 90,
    anchor: [0, 0],
    scale: 2,
  });
  expect(transformed.featureIds).toEqual(stations.layers[0]!.featureIds);
  if (transformed.geometry_type !== 'point') throw Error('Expected points');
  expect(transformed.shapes.xx[1]).toBeCloseTo(12);
  expect(transformed.shapes.yy[1]).toBeCloseTo(-7);
  const keptBounds = await run('filter-bounds', stations, { bbox: [-1, -1, 1, 1] });
  expect(keptBounds.data?.getRecordAt(0)).toMatchObject({ a: 0 });
  expect(keptBounds.featureIds).toHaveLength(1);
  const outside = await run('filter-bounds', stations, { bbox: [100, 100, 110, 110] });
  expect(outside.geometry_type).toBe('point');
  expect(outside.featureIds).toHaveLength(0);
  const line = (coordinates: number[][]) => ({ type: 'LineString', coordinates });
  const road = line([
    [-1, 1],
    [5, 1],
  ]);
  const paths = fixture([
    road,
    line([
      [2, -1],
      [2, 6],
    ]),
  ]);
  const crossing = await run('intersections', paths, { tolerance: 0.00001 });
  if (crossing.geometry_type !== 'point') throw Error('Expected points');
  expect(Array.from(crossing.shapes.xx)).toEqual([2]);
  expect(Array.from(crossing.shapes.yy)).toEqual([1]);
  const roads = fixture([road]);
  expect((await run('intersections', roads)).featureIds).toHaveLength(0);
  const mask = data([box(0, 3)], 'b');
  const { buildVectorDataset } = await import('../../../src/engine/data/vector');
  const joined = await buildVectorDataset({
    id: 'd',
    name: 's',
    info: roads.info,
    previous: roads,
    staged: [{ ...mask, crs: roads.info.crs }],
    adapters: defaultDataAdapters,
  });
  const invalidMask = {
    ...joined,
    layers: joined.layers.map((layer) =>
      layer.id === 'b'
        ? { ...layer, data: roads.layers[0]!.data, fields: roads.layers[0]!.fields }
        : layer,
    ),
  };
  await expect(run('divide', invalidMask, { maskLayerId: 'b', fields: ['a'] })).rejects.toThrow(
    'overwrite',
  );
  const parts = await run('divide', joined, { maskLayerId: 'b', fields: ['b'] });
  expect(parts.geometry_type).toBe('polyline');
  expect(parts.featureIds).toHaveLength(2);
  if (parts.geometry_type !== 'polyline') throw Error('Expected split lines');
  expect(parts.shapes.featureOffsets[2]).toBe(3);
  expect(parts.data?.getRecords().map((row) => row.b)).toContain(0);
  const denied = new AbortController();
  denied.abort();
  await expect(
    catalog
      .find((d) => d.id === 'geometry.divide')!
      .execute(joined, 'a', { maskLayerId: 'b' }, denied.signal),
  ).rejects.toMatchObject({ name: 'AbortError' });
}
it('runs six geometry products on detached native layers', () =>
  checkGeometryExtensions(definitions));

it('rejects malformed options and CRS-sensitive thresholds before dispatch', () => {
  const op = (name: string) => definitions.find((item) => item.id === 'geometry.' + name)!;
  for (const options of [
    { shift: [1, NaN] },
    { rotate: Infinity },
    { scale: 0 },
    { shift: ['2', '3'] },
    { anchor: [1, 3] },
    { rotate: 5, where: 'true' },
    { scale: [2, 3] },
    { shift: [0, 0] },
  ]) {
    expect(() => op('affine').validate(options)).toThrow();
  }
  for (const options of [
    { minArea: -1 },
    { minArea: 1, minVertices: 5 },
    { minVertices: 1.5 },
    { minVertices: 0 },
    {},
  ]) {
    expect(() => op('filter-islands').validate(options)).toThrow();
  }
  expect(() => op('filter-slivers').validate({ minArea: 1, weighted: 'true' })).toThrow();
  for (const fields of [['x=x()'], ['*'], ['__proto__'], ['a', 'a'], [1], []]) {
    expect(() => op('divide').validate({ maskLayerId: 'm', fields })).toThrow();
  }
  expect(() => op('intersections').validate({ tolerance: -2 })).toThrow();
  expect(() => op('filter-bounds').validate({ bbox: [4, 20, 3, 12] })).toThrow();
  const target = sample().layers[0]!;
  expect(() => op('filter-islands').check(target, CRSDefinitions.WGS84, { minArea: 1 })).toThrow();
  expect(() => op('filter-slivers').check(target, undefined, { minArea: 1 })).toThrow();
});
