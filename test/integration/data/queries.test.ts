import { createWorkspace } from '../../../src/runtime/presets/headless';
import { parseCRS, createCRSService } from '../../../src/domain/geo/crs/crs';
import { describe, it, expect } from 'vitest';
import { Catalog, type SourceRecord } from '../../../src/engine/workspace/catalog';
import { Caller } from '../../../src/engine/workspace/access';
import { buildVectorDataset, layerToGeoJSON, stageGeoJSON } from '../../../src/engine/data/vector';
import { defaultDataAdapters as adapters } from '../../../src/runtime/plugins/data/adapters';
import { bindFeatures, bindTopology } from '../../../src/engine/data/queries';
import { applyFeatureChanges } from '../../../src/engine/editing/advanced/features';
import { planAdvancedEdit } from '../../../src/engine/editing/advanced';
import { arcIndex } from '../../../src/domain/data/arcs';
import { validateVectorDataset } from '../../../src/domain/data/validate';

const layer = { sourceId: 'roads', dataLayerId: 'a' };
const road = { ...layer, featureId: 'road' };
const reverse = { sourceId: 'borders', dataLayerId: 'b', featureId: 100 };
const line = [
  [0, 0],
  [1, 1],
  [2, 0],
];
function feature(id: string | number, coordinates: unknown, kind = 'LineString') {
  return {
    type: 'Feature',
    id,
    geometry: coordinates === null ? null : { type: kind, coordinates },
    properties: { label: 'x', extra: { key: 'value' } },
  };
}
function prepare(id: string, sourceId: string, ...features: unknown[]) {
  return stageGeoJSON(
    { type: 'FeatureCollection', features },
    { sourceId, layerId: id, name: 'roads', adapters },
  );
}
async function fixture() {
  const staged = [
    prepare('a', 'roads', feature('road', line), feature(1, null), feature('1', line)),
    prepare('b', 'borders', feature(100, line.slice().reverse())),
    prepare(
      'c',
      'roads',
      feature(
        1,
        [
          [1, 1],
          [0, 0],
        ],
        'MultiPoint',
      ),
    ),
  ];
  const dataset = await buildVectorDataset({
    id: 'major',
    name: 'areas',
    info: {},
    staged,
    adapters,
  });
  const catalog = new Catalog();
  const sources = new Map<string, SourceRecord>();
  for (const id of ['roads', 'borders'])
    sources.set(id, { snapshot: { id, name: id, type: 'vector', config: {} }, generation: id });
  catalog.publish({
    base: catalog.state,
    sources,
    origin: 'system',
    sourceIds: [...sources.keys()],
    datasets: new Map([['major', { dataset, changed: ['topology'] }]]),
  });
  const caller = new Caller({ editing: false, readOnly: true }, undefined, () => {});
  return {
    catalog,
    dataset,
    caller,
    features: bindFeatures(catalog, caller),
    topology: bindTopology(catalog, caller),
  };
}

describe('detached workspace query services', () => {
  it('returns detached row properties, schemas and geometry without a map or an editor', async () => {
    const { features, dataset } = await fixture();
    const page = features.page(layer, { limit: 1, fields: ['extra'], geometry: true });
    expect(page.nextOffset).toEqual(1);
    expect(page.items[0]).toMatchObject({
      feature: road,
      properties: { extra: { key: 'value' } },
      geometry: { type: 'LineString', coordinates: line },
    });
    expect(page.items[0].properties).not.toHaveProperty('label');
    const item = page.items[0];
    if (item.properties?.extra && typeof item.properties.extra === 'object')
      Object.assign(item.properties.extra, { key: 'changed' });
    if (item.geometry?.type === 'LineString') item.geometry.coordinates[0][0] = 700;
    expect(features.get(road, { geometry: true }).properties).toEqual({
      label: 'x',
      extra: { key: 'value' },
    });
    expect(features.get(road, { geometry: true }).geometry).toEqual({
      type: 'LineString',
      coordinates: line,
    });
    expect(features.ids(layer, { offset: 1 })).toMatchObject({ count: 3, items: [1, '1'] });
    expect(
      features.get({ ...layer, featureId: 1 }, { geometry: true, fields: [] }),
    ).not.toHaveProperty('properties');
    expect(features.fromRow(layer, 2, page.snapshot).featureId).toBe('1');
    expect(features.bounds(road)).toEqual([0, 0, 2, 1]);
    expect(features.bounds({ ...layer, featureId: 1 })).toBeUndefined();
    const info = features.describe(layer);
    expect(info.count).toBe(3);
    expect(info.fields).not.toBe(dataset.layers[0].fields);
    expect(() => features.get({ ...road, sourceId: 'borders' })).toThrow();
  });
  it('rejects obsolete snapshots and aborts continued batches without mutating detached earlier results', async () => {
    const { catalog, features, topology, dataset } = await fixture();
    const origin = features.snapshot(layer);
    const [arc] = topology.parts(road)[0];
    const iter = features.batches(layer, { limit: 1 })[Symbol.asyncIterator]();
    await iter.next();
    catalog.publish({
      base: catalog.state,
      origin: 'local',
      sourceIds: ['roads'],
      datasets: new Map([[dataset.id, { dataset, changed: ['attributes'] }]]),
    });
    await expect(iter.next()).rejects.toMatchObject({ code: 'STALE_REFERENCE' });
    expect(() => features.fromRow(layer, 1, origin)).toThrow();
    expect(topology.owners(arc)).toHaveLength(3);
    const point = topology.point({ ...layer, dataLayerId: 'c', featureId: 1 }, 0);
    expect(topology.inspect(point).coordinate).toEqual([1, 1]);
    catalog.publish({
      base: catalog.state,
      origin: 'local',
      sourceIds: ['roads'],
      datasets: new Map([[dataset.id, { dataset, changed: ['topology'] }]]),
    });
    expect(() => topology.owners(arc)).toThrow();
    expect(() => topology.inspect(point)).toThrow();
    const cancellation = {
      aborted: true,
      onAbort() {
        return () => {};
      },
    };
    expect(() => features.page(layer, { signal: cancellation })).toThrow();
    await expect(
      features.batches(layer, { signal: cancellation })[Symbol.asyncIterator]().next(),
    ).rejects.toThrow();
  });
  it('decodes ~0, distinguishes interior vertices and checks every shared owner before access', async () => {
    const { catalog, topology, dataset } = await fixture();
    const [forward] = topology.parts(road)[0];
    const [backward] = topology.parts(reverse)[0];
    expect(backward.arcId).toBe(~forward.arcId);
    const directed = forward.arcId < 0 ? forward : backward;
    expect(topology.vertex(directed, 0)).toMatchObject({ arcId: 0, offset: 2 });
    const interior = topology.inspect(topology.vertex(directed, 1));
    expect(interior.coordinate).toEqual([1, 1]);
    expect(interior.node).toBeUndefined();
    expect(interior.owners).toHaveLength(3);
    expect(topology.bounds(directed)).toEqual([0, 0, 2, 1]);
    const scoped = new Caller(
      { editing: false, readOnly: true },
      ({ sourceIds }) => !sourceIds?.includes('borders'),
      () => {},
    );
    await scoped.refresh(['roads', 'borders']);
    const visible = bindTopology(catalog, scoped);
    expect(() => visible.inspect(topology.vertex(directed, 0))).toThrow();
    expect(() => visible.owners(forward)).toThrow();
    expect(() => visible.bounds(forward)).toThrow();
    expect(() => bindFeatures(catalog, scoped).get(reverse)).toThrow();
    expect(bindFeatures(catalog, scoped).get(road).feature).toEqual(road);
    expect(dataset.arcs?.xx).toEqual(new Float64Array([0, 1, 2]));
  });
  it('moves only selected rows, keeping a single internal shared copy with directed IDs and a reversible prior root', async () => {
    const { dataset } = await fixture();
    const a = dataset.layers[0];
    const b = dataset.layers[1];
    const original = layerToGeoJSON(b, dataset.arcs);
    const changes = await planAdvancedEdit(dataset, a, {
      type: 'moveSelected',
      target: layer,
      featureIds: ['road', '1'],
      delta: [2, 3],
    });
    const request = changes[0];
    if (request.type !== 'feature.translate') throw new Error('Expected native translation');
    const result = await applyFeatureChanges(dataset, [request], undefined, adapters);
    const moved = result.dataset;
    validateVectorDataset(moved);
    const movedLayer = moved.layers[0];
    if (movedLayer.geometry_type !== 'polyline' || b.geometry_type !== 'polyline')
      throw new Error('Expected polylines');
    expect(moved.arcs?.nn.length).toBe(2);
    expect(movedLayer.shapes.arcIds[0]).toBe(movedLayer.shapes.arcIds[1]);
    expect(arcIndex(movedLayer.shapes.arcIds[0])).toBe(1);
    expect(arcIndex(b.shapes.arcIds[0])).toBe(0);
    expect(result.changed).toContain('topology');
    expect(layerToGeoJSON(movedLayer, moved.arcs).features[0].geometry).toEqual({
      type: 'LineString',
      coordinates: [
        [2, 3],
        [3, 4],
        [4, 3],
      ],
    });
    expect(layerToGeoJSON(moved.layers[1], moved.arcs)).toEqual(original);
    expect(dataset.arcs?.nn.length).toBe(1);
    expect(dataset.arcs?.xx).toEqual(new Float64Array([0, 1, 2]));
    expect(movedLayer.featureIds).toBe(a.featureIds);
    await expect(
      applyFeatureChanges(dataset, [request], AbortSignal.abort(), adapters),
    ).rejects.toThrow();
    await expect(
      applyFeatureChanges(dataset, [{ ...request, delta: [Infinity, 0] }]),
    ).rejects.toThrow();
    await expect(applyFeatureChanges(dataset, [{ ...request, delta: [2, 0] }])).rejects.toThrow(
      'unselected',
    );
    expect(dataset.arcs?.xx).toEqual(new Float64Array([0, 1, 2]));
  });
});

it('pins a public batch to one source and its original options, including the live cancellation signal', async () => {
  const w = await createWorkspace();
  try {
    const entry = (id: string) => ({
      id,
      type: 'vector' as const,
      format: 'geojson',
      preserveCrs: true,
      data: {
        type: 'FeatureCollection',
        features: [1, 2, 3].map((row) => ({
          type: 'Feature',
          id: row,
          properties: { label: id + row, other: 'hidden' },
          geometry: {
            type: 'LineString',
            coordinates: [
              [0, 0],
              [1, row],
            ],
          },
        })),
      },
    });
    const full = createCRSService().convert(parseCRS(4326), 'projjson');
    const ready = await w.sources.preflightSource({
      entries: [
        { ...entry('a'), crs: parseCRS(4326) },
        { ...entry('b'), crs: full },
      ],
    });
    if (ready.status !== 'ready') throw Error(ready.status);
    expect(ready.plan.buildCount).toBe(1);
    expect(ready.plan.items.map((item) => item.finalCrs)).toEqual([full, full]);
    expect(ready.plan.items.map((item) => item.transform)).toEqual([false, false]);
    await w.sources.confirmSource(ready.plan);
    expect(w.crs).toEqual(full);
    const ref = (sourceId: string) => ({
      sourceId,
      dataLayerId: w.getSource(sourceId)!.getLayers()[0].id,
    });
    const a = ref('a'),
      b = ref('b');
    expect(w.features.snapshot(a)).toEqual(w.features.snapshot(b));
    const controller = new AbortController();
    const target = { ...a };
    const options = {
      fields: ['label'],
      offset: 0,
      limit: 1,
      geometry: false,
      signal: controller.signal,
      snapshot: { ...w.features.snapshot(a) },
    };
    const stream = w.features.batches(target, options)[Symbol.asyncIterator]();
    const pinned = w.features.batches(target, options)[Symbol.asyncIterator]();
    options.snapshot.revision++;
    const first = await stream.next();
    expect(first.value.items[0].properties).toEqual({ label: 'a1' });
    first.value.snapshot.revision++;
    Object.assign(target, b);
    options.fields[0] = 'other';
    options.limit = 2;
    options.geometry = true;
    options.signal = new AbortController().signal;
    await expect(pinned.next()).resolves.toMatchObject({
      value: { items: [{ properties: { label: 'a1' } }] },
    });
    const second = await stream.next();
    expect(second.value.items).toHaveLength(1);
    expect(second.value.items[0].properties).toEqual({ label: 'a2' });
    expect(second.value.items[0]).not.toHaveProperty('geometry');
    controller.abort();
    await expect(stream.next()).rejects.toMatchObject({ code: 'CANCELLED' });
  } finally {
    await w.dispose();
  }
});
