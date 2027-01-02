import { createDataTable } from '../../../src/domain/data/table';
import { defaultDataAdapters as adapters } from '../../../src/runtime/plugins/data/adapters';
import { describe, expect, it, vi } from 'vitest';
import {
  buildVectorDataset,
  layerToGeoJSON,
  projectVectorDataset,
  stageGeoJSON,
} from '../../../src/engine/data/vector';
import { createArcUsage } from '../../../src/domain/data/arc-usage';
import { createNodeIndex } from '../../../src/domain/data/nodes';
import { parseCRS } from '../../../src/domain/geo/crs/crs';
import { validateVectorDataset } from '../../../src/domain/data/validate';

const info = { crs: parseCRS(4326) };
const target = { id: 'target', name: 'areas', info };
function feature(id: string | number, geometry: unknown, properties: Record<string, unknown> = {}) {
  return { type: 'Feature', id, geometry, properties };
}
function stage(id: string, ...features: unknown[]) {
  return stageGeoJSON(
    { type: 'FeatureCollection', features },
    { sourceId: id, layerId: id, name: id, crs: info.crs },
  );
}
const west = feature('west', {
  type: 'Polygon',
  coordinates: [
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
      [0, 0],
    ],
  ],
});
const east = feature(5, {
  type: 'Polygon',
  coordinates: [
    [
      [1, 0],
      [2, 0],
      [2, 1],
      [1, 1],
      [1, 0],
    ],
  ],
});
const road = feature('shared', {
  type: 'LineString',
  coordinates: [
    [1, 0],
    [1, 1],
  ],
});
const blank = feature('missing', null, { key: '9007199254740993', amount: '0.0100' });

describe('native joint topology', () => {
  it('validates new geometry and layer IDs before building over an already published dataset', async () => {
    const previous = await buildVectorDataset({
      ...target,
      adapters,
      staged: [stage('plots', west)],
    });
    const build = vi.fn(adapters.topology.build);
    const append = (part: ReturnType<typeof stage>) =>
      buildVectorDataset({ ...target, previous, builder: { build }, staged: [part] });
    const broken = stage('bad', road);
    broken.arcs!.bb[0] += 1;
    await expect(append(broken)).rejects.toThrow('Stale arc bounds');
    await expect(append(stage('plots', road))).rejects.toThrow('Duplicate layer');
    await expect(append(stage('plots', blank))).rejects.toThrow('Duplicate layer');
    const points = stage('sites', feature(12, { type: 'Point', coordinates: [1, 2] }));
    const point = points.layers[0];
    if (point.geometry_type !== 'point') throw new Error('Expected point');
    point.shapes.yy[0] = Infinity;
    await expect(append(points)).rejects.toThrow('Non-finite coordinate');
    expect(build).not.toHaveBeenCalled();
    expect(previous.layers).toHaveLength(1);
    validateVectorDataset(previous);
  });
  it('adds a table without reading old rows or rebuilding any geometry', async () => {
    const previous = await buildVectorDataset({
      ...target,
      adapters,
      staged: [stage('plots', west)],
    });
    const rows = vi.spyOn(previous.layers[0].data!, 'getRecords');
    const next = await buildVectorDataset({ ...target, previous, staged: [stage('notes', blank)] });
    expect(rows).not.toHaveBeenCalled();
    expect(next.layers[0]).toBe(previous.layers[0]);
    expect(next.arcs).toBe(previous.arcs);
    expect(next.layers[1].data?.getRecordAt(0)).toEqual(blank.properties);
  });
  it('derives full bounds and offsets at the domain boundary, independent of builder caches', async () => {
    const staged = [stage('line', road)];
    const result = await buildVectorDataset({
      ...target,
      staged,
      builder: {
        async build(inputs) {
          const output = await adapters.topology.build(inputs);
          return {
            ...output,
            arcs: {
              nn: output.arcs.nn,
              xx: output.arcs.xx,
              yy: output.arcs.yy,
              bb: new Float64Array(4),
              ii: Uint32Array.of(9),
              zz: Float64Array.of(0, 0),
            },
          };
        },
      },
    });
    expect(result.arcs?.ii).toEqual(Uint32Array.of(0));
    expect(result.arcs?.bb).toEqual(Float64Array.of(1, 0, 1, 1));
    expect(result.arcs?.zz).toBeUndefined();
    validateVectorDataset(result);
  });

  it.each(['coordinates', 'lengths', 'references'])(
    'rejects corrupted builder %s before publication',
    async (kind) => {
      const staged = [stage('line', road)];
      const operation = buildVectorDataset({
        ...target,
        staged,
        builder: {
          async build(inputs) {
            const output = await adapters.topology.build(inputs);
            if (kind === 'coordinates') output.arcs.yy[0] = Number.NaN;
            if (kind === 'lengths') output.arcs.nn[0]++;
            if (kind === 'references') output.shapesByLayer.get('line')!.arcIds[0] = -2;
            return output;
          },
        },
      });
      await expect(operation).rejects.toThrow(/arc|vertex|coordinate/i);
    },
  );
  it('builds once across sources including a reversed shared edge, retains records and appends atomically', async () => {
    const build = vi.fn(adapters.topology.build);
    const dataset = await buildVectorDataset({
      adapters,
      ...target,
      staged: [stage('areas', west, blank, east), stage('road', road)],
      builder: { build },
    });
    expect(build).toHaveBeenCalledTimes(1);
    const [areas, line] = dataset.layers;
    expect(areas.data?.getRecordAt(1)).toEqual(blank.properties);
    expect(areas.featureIds).toEqual(['west', 'missing', 5]);
    expect(layerToGeoJSON(areas, dataset.arcs).features[1]).toEqual(blank);
    if (line.geometry_type !== 'polyline' || !dataset.arcs) throw new Error('Missing line');
    const usage = createArcUsage(dataset);
    const affected: string[] = [];
    const shared = line.shapes.arcIds[0];
    usage.forEachFeature(shared, (layer, row) => {
      affected.push(`${layer.sourceId}/${layer.featureIds[row]}`);
    });
    expect(affected).toEqual(['areas/west', 'areas/5', 'road/shared']);
    const vertices = dataset.arcs.xx.slice();
    const previous = layerToGeoJSON(areas, dataset.arcs);
    const next = await buildVectorDataset({
      adapters,
      ...target,
      previous: dataset,
      staged: [
        stage(
          'split',
          feature(7, {
            type: 'LineString',
            coordinates: [
              [1, 1],
              [3, 4],
            ],
          }),
        ),
      ],
      builder: { build },
    });
    expect(build).toHaveBeenCalledTimes(2);
    expect(next.arcs).not.toBe(dataset.arcs);
    expect(dataset.arcs.xx).toEqual(vertices);
    expect(layerToGeoJSON(next.layers[0], next.arcs)).toEqual(previous);
    expect(layerToGeoJSON(next.layers[1], next.arcs).features).toEqual([road]);
    const points = stage('points', feature('p', { type: 'Point', coordinates: [0, 0] }));
    const appended = await buildVectorDataset({
      adapters,
      ...target,
      previous: next,
      staged: [points, stage('table', blank)],
      builder: { build },
    });
    expect(build).toHaveBeenCalledTimes(2);
    expect(appended.arcs).toBe(next.arcs);
    expect(appended.layers).toHaveLength(5);
  });
  it('remaps contiguous input identically to the complete vendor topology adapter', async () => {
    const areas = stage(
      'polygons',
      west,
      blank,
      east,
      feature('holed', {
        type: 'Polygon',
        coordinates: [
          [
            [3, 1],
            [7, 1],
            [7, 5],
            [3, 5],
            [3, 1],
          ],
          [
            [4, 2],
            [4, 3],
            [5, 3],
            [5, 2],
            [4, 2],
          ],
        ],
      }),
    );
    const empty = stageGeoJSON(blank, {
      sourceId: 'other',
      layerId: 'empty',
      name: 'empty',
      geometryType: 'polygon',
    });
    const compact = await buildVectorDataset({ ...target, adapters, staged: [areas] });
    const full = await buildVectorDataset({
      ...target,
      adapters,
      staged: [areas, { ...empty, splitContacts: true }],
    });
    const combined = await buildVectorDataset({ ...target, adapters, staged: [areas, empty] });
    expect(combined).toEqual(full);
    expect(compact.layers[0].shapes).toEqual(full.layers[0].shapes);
    expect(compact.arcs).toEqual(full.arcs);
    expect(layerToGeoJSON(compact.layers[0], compact.arcs)).toEqual(
      layerToGeoJSON(full.layers[0], full.arcs),
    );
  });
  it('appends reversed multi-part paths to published polygons identically to the full topology builder', async () => {
    const previous = await buildVectorDataset({
      ...target,
      adapters,
      staged: [stage('left', west), stage('right', east)],
    });
    const saved = previous.arcs!.xx.slice();
    const roads = stage(
      'roads',
      road,
      blank,
      feature('opposite', {
        type: 'MultiLineString',
        coordinates: [
          [
            [1, 1],
            [1, 0],
          ],
          [
            [0, 0],
            [0, 1],
            [1, 1],
          ],
          [
            [1, 0],
            [2, 0],
            [2, 1],
          ],
        ],
      }),
    );
    const empty = stageGeoJSON(blank, {
      sourceId: 'other',
      layerId: 'empty',
      name: 'empty',
      geometryType: 'polygon',
    });
    const append = (splitContacts: boolean) =>
      buildVectorDataset({
        ...target,
        adapters,
        previous,
        staged: [roads, { ...empty, splitContacts }],
      });
    const packed = await append(false);
    const full = await append(true);
    expect(packed).toEqual(full);
    expect(previous.arcs!.xx).toEqual(saved);
    const paths = packed.layers[2];
    if (paths.geometry_type !== 'polyline') throw new Error('Expected polyline');
    expect(paths.shapes.arcIds[1]).toBe(~paths.shapes.arcIds[0]);
    expect(createArcUsage(packed).isShared(paths.shapes.arcIds[0])).toBe(true);
    validateVectorDataset(packed);
  });
  it('preserves holes and multiple polygon shells', async () => {
    const shell = [
      [0, 0],
      [8, 0],
      [8, 8],
      [0, 8],
      [0, 0],
    ];
    const hole = [
      [1, 1],
      [1, 2],
      [2, 2],
      [2, 1],
      [1, 1],
    ];
    const other = [
      [10, 0],
      [12, 0],
      [12, 1],
      [10, 0],
    ];
    const input = feature('x', { type: 'MultiPolygon', coordinates: [[shell, hole], [other]] });
    const result = await buildVectorDataset({
      adapters,
      ...target,
      staged: [stage('islands', input)],
    });
    expect(layerToGeoJSON(result.layers[0], result.arcs).features[0]).toEqual(input);
  });
  it('preserves empty geometry and IDs while reprojection creates new coordinate columns', async () => {
    const points = stage(
      'places',
      blank,
      feature(1, {
        type: 'MultiPoint',
        coordinates: [
          [116.39, 39.9],
          [0, 0],
        ],
      }),
    );
    const dataset = await buildVectorDataset({ adapters, ...target, staged: [points] });
    const mercator = await projectVectorDataset(
      dataset,
      parseCRS('Web Mercator'),
      undefined,
      adapters,
    );
    const restored = await projectVectorDataset(mercator, info.crs, undefined, adapters);
    const input = dataset.layers[0];
    const output = restored.layers[0];
    if (input.geometry_type !== 'point' || output.geometry_type !== 'point')
      throw new Error('Expected points');
    expect(output.shapes.xx[0]).toBeCloseTo(116.39, 9);
    expect(output.shapes.yy[0]).toBeCloseTo(39.9, 9);
    expect(output.shapes.xx).not.toBe(input.shapes.xx);
    expect(output.shapes.featureOffsets).toEqual(new Uint32Array([0, 0, 2]));
    expect(output.featureIds).toEqual(['missing', 1]);
    expect(dataset.arcs).toBeUndefined();
  });
  it('keeps null geometry, stable IDs and attribute rows aligned across mixed layers', async () => {
    const rows = [
      feature('null', null, { n: 0 }),
      road,
      feature(7, { type: 'Point', coordinates: [3, 4] }, { n: 7 }),
      west,
      feature('end', null, { n: 9 }),
    ];
    const independent = stage('independent', road, { ...west, id: road.id });
    expect(independent.layers.map((layer) => layer.featureIds)).toEqual([[road.id], [road.id]]);
    const mixed = stage('mixed', ...rows);
    const data = await buildVectorDataset({ ...target, adapters, staged: [mixed] });
    validateVectorDataset(data);
    expect(data.layers.map((layer) => layer.geometry_type)).toEqual([
      'polyline',
      'point',
      'polygon',
    ]);
    expect(data.layers[0].featureIds).toEqual(['null', road.id, 'end']);
    expect(data.layers[1].featureIds).toEqual([7]);
    expect(data.layers[2].featureIds).toEqual(['west']);
    expect(data.layers[0].data?.getRecordAt(2)).toMatchObject({ n: 9 });
    const output = layerToGeoJSON(data.layers[0], data.arcs).features;
    expect(output.map((row) => row.geometry)).toEqual([null, road.geometry, null]);
    expect(() =>
      stageGeoJSON(
        { type: 'FeatureCollection', features: rows },
        { sourceId: 'x', layerId: 'l', name: 'Layer', geometryType: 'polyline' },
      ),
    ).toThrow('Incompatible');
    const assigned = stageGeoJSON(
      { type: 'FeatureCollection', features: rows },
      { sourceId: 'x', layerId: 'l', name: 'Layer', featureIds: [11, 12, 13, 14, 15] },
    );
    expect(assigned.layers.map((layer) => layer.featureIds)).toEqual([[11, 12, 15], [13], [14]]);
  });

  it('rejects lossy inputs, publication failure, cancellation and stale bounds', async () => {
    expect(() => stage('a', feature('x', { type: 'Point', coordinates: [1, 2, 3] }))).toThrow();
    const coordinates = [
      [0, 0],
      [1, 2],
      [2, 3],
    ];
    Reflect.deleteProperty(coordinates, '1');
    expect(() => stage('a', feature('holey', { type: 'LineString', coordinates }))).toThrow(
      'finite XY',
    );
    expect(() => stage('a', blank, blank)).toThrow();
    expect(() => stage('a', feature(9007199254740992, null))).toThrow();
    const input = stage('a', road);
    await expect(
      buildVectorDataset({ adapters, ...target, staged: [input], signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    const dataset = await buildVectorDataset({ adapters, ...target, staged: [input] });
    if (!dataset.arcs) throw new Error('Missing arcs');
    const nodes = createNodeIndex(dataset);
    nodes.move(0, -1, 0);
    validateVectorDataset(dataset);
    dataset.arcs.bb[0] = 99;
    expect(() => validateVectorDataset(dataset)).toThrow('bounds');
  });
});

it('publishes native attribute storage without copying rows, dropping sparse schema or rebuilding topology for points', async () => {
  const input = stage(
    'sensors',
    feature(42, { type: 'Point', coordinates: [0, 2] }, { id: 1 }),
    feature('z', null, { later: '0037', amount: '983741.00200' }),
  );
  const rows = input.layers[0].data!.getRecords();
  rows[1].key = 9007199254740993n;
  input.layers[0].fields?.push({ name: 'key', type: 'int64', nullable: true });
  const build = vi.fn(adapters.topology.build);
  const dataset = await buildVectorDataset({
    ...target,
    adapters,
    builder: { build },
    staged: [input],
  });
  const { default: vendor } = await import('../../../src/integrations/mapshaper/vendor-esm');
  const table = dataset.layers[0].data!;
  expect(table).toBeInstanceOf(vendor.internal.DataTable);
  expect(table.getRecords()).toBe(rows);
  expect(table.getRecordAt(1)).toEqual({
    later: '0037',
    amount: '983741.00200',
    key: 9007199254740993n,
  });
  expect(table.getFields()).toEqual(['id', 'later', 'amount', 'key']);
  expect(dataset.layers[0].featureIds).toEqual([42, 'z']);
  expect(build).not.toHaveBeenCalled();
  const empty = stage('blank', blank);
  const schema = empty.layers[0].fields!;
  const result = await buildVectorDataset({
    ...target,
    adapters,
    staged: [
      {
        ...empty,
        layers: [
          {
            ...empty.layers[0],
            geometry_type: 'table',
            shapes: null,
            featureIds: [],
            data: createDataTable([]),
          },
        ],
      },
    ],
  });
  const vacant = result.layers[0].data!;
  expect(vacant).toBeInstanceOf(vendor.internal.DataTable);
  expect(vacant.size()).toBe(0);
  expect(vacant.getFields()).toEqual(schema.map((field) => field.name));
});

it('accounts source and scratch columns separately, discards stale thresholds and keeps formal buffers live', async () => {
  const { toMapshaperDataset } = await import(
    '../../../src/integrations/mapshaper/topology/native'
  );
  const { ComputeMemory, datasetColumns } = await import('../../../src/engine/compute/memory');
  const data = await buildVectorDataset({
    ...target,
    adapters,
    staged: [stage('parcels', west, east), stage('lines', road)],
  });
  if (!data.arcs) throw new Error('Missing shared boundary');
  data.arcs.zz = new Float64Array(data.arcs.xx.length).fill(3);
  const previous = data.arcs.xx.slice();
  const budget = new ComputeMemory(2 ** 20);
  const baseline = budget.pinDatasets('source', [data]);
  const native = toMapshaperDataset(data);
  const collection = native.arcs;
  if (!collection?.getVertexData || !collection.updateVertexData)
    throw new Error('Missing topology reader');
  const raw = collection.getVertexData();
  const selected = [raw.nn, raw.ii, raw.xx, raw.yy, raw.zz, raw.bb];
  const columns: ArrayBufferView[] = [];
  for (const item of selected) if (ArrayBuffer.isView(item)) columns.push(item);
  expect(columns).toHaveLength(6);
  const originals = new Set(datasetColumns(data).map((column) => column.buffer));
  expect(columns.every((column) => !originals.has(column.buffer))).toBe(true);
  const release = budget.pin('worker', columns);
  const peak = budget.stats.used;
  const scratch = budget.stats.owners.worker;
  expect(scratch).toBeGreaterThan(0);
  const nextX = Float64Array.from(raw.xx);
  nextX[0] -= 4;
  collection.updateVertexData(Int32Array.from(raw.nn), nextX, Float64Array.from(raw.yy));
  const current = collection.getVertexData();
  expect(current.zz).toBeNull();
  expect(data.arcs.xx).toEqual(previous);
  expect(data.arcs.zz[0]).toBe(3);
  const bb = current.bb;
  if (!bb) throw new Error('Expected rebuilt native arc bounds');
  expect(bb[0]).toBe(Math.min(...nextX.subarray(0, current.nn[0])));
  release();
  const permanent = budget.stats.used;
  expect(peak).toBe(permanent + scratch);
  baseline();
  expect(budget.stats.used).toBe(0);
  console.info({
    nativeColumns: columns.length,
    peak,
    permanent,
    scratch,
    released: budget.stats.used,
  });
});

it('reports one private reconstruction per batch without detaching caller-owned columns', async () => {
  const batch = stage(
    'segments',
    ...Array.from({ length: 8000 }, (_, i) =>
      feature(i, {
        type: 'LineString',
        coordinates: [
          [i % 400, Math.floor(i / 400)],
          [(i % 400) + 0.25, Math.floor(i / 400) + 0.25],
          [(i % 400) + 0.5, Math.floor(i / 400) + 0.5],
        ],
      }),
    ),
  );
  const lengths = batch.arcs!.nn.slice();
  const owner = batch.arcs!.xx.slice();
  const samples: number[] = [];
  const build = vi.fn(adapters.topology.build);
  const columns = (dataset: NonNullable<typeof batch.arcs>) =>
    dataset.nn.byteLength +
    dataset.ii.byteLength +
    dataset.xx.byteLength +
    dataset.yy.byteLength +
    dataset.bb.byteLength;
  let output = 0;
  for (let i = 0; i < 33; i++) {
    const started = performance.now();
    const result = await buildVectorDataset({
      ...target,
      adapters,
      builder: { build },
      staged: [batch],
    });
    const elapsed = performance.now() - started;
    if (i >= 3) samples.push(elapsed);
    expect(result.layers[0].featureIds).toHaveLength(8000);
    output = columns(result.arcs!);
    expect(result.arcs!.xx.length).toBe(24000);
  }
  expect(build).toHaveBeenCalledTimes(33);
  expect(batch.arcs!.nn).toEqual(lengths);
  expect(batch.arcs!.xx).toEqual(owner);
  samples.sort((a, b) => a - b);
  console.info({
    n: samples.length,
    warmups: 3,
    rows: 8000,
    vertices: 24000,
    topologyCalls: build.mock.calls.length,
    p50: samples[14],
    p95: samples[28],
    inputBytes: columns(batch.arcs!),
    outputBytes: output,
  });
});

it('uses the pinned vendor entry for one draft, accepts rewritten paths and owns only private columns', async () => {
  const { default: vendor } = await import('../../../src/integrations/mapshaper/vendor-esm');
  const staged = stage(
    'roads',
    road,
    feature('other', {
      type: 'LineString',
      coordinates: [
        [1, 1],
        [1, 0],
      ],
    }),
  );
  const owners = staged.arcs!;
  const boundary = vendor.internal.buildTopology;
  const spy = vi.spyOn(vendor.internal, 'buildTopology').mockImplementation((dataset) => {
    const raw = dataset.arcs!.getVertexData!();
    expect(dataset.layers[0].data).toBeUndefined();
    expect(raw.xx.buffer).not.toBe(owners.xx.buffer);
    expect(raw.yy.buffer).not.toBe(owners.yy.buffer);
    expect(raw.nn.buffer).not.toBe(owners.nn.buffer);
    expect(raw.zz).toBeNull();
    expect(raw.ii.byteLength).toBe(raw.nn.length * 4);
    expect(raw.bb!.byteLength).toBe(raw.nn.length * 32);
    expect(dataset.layers[0].shapes).toEqual([[[0]], [[1]]]);
    boundary(dataset);
    expect(dataset.layers[0].shapes).toEqual([[[0]], [[~0]]]);
  });
  try {
    const result = await buildVectorDataset({ ...target, adapters, staged: [staged] });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(result.layers[0].shapes).toMatchObject({ arcIds: Int32Array.of(0, ~0) });
    expect(result.arcs!.nn).toEqual(Uint32Array.of(2));
    expect(owners.nn).toEqual(Uint32Array.of(2, 2));
  } finally {
    spy.mockRestore();
  }
});
