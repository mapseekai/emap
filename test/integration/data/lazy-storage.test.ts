import { createArcCollection } from '../../../src/domain/data/arcs';
import { DatasetSpatialIndex } from '../../../src/engine/query/spatial/dataset-index';
import { afterEach, expect, it, vi } from 'vitest';
import { createDataAdapters } from '../../../src/runtime/plugins/data/adapters';
import { stageGeoJSON, buildVectorDataset } from '../../../src/engine/data/vector';

const vendor = '../../../src/integrations/mapshaper/vendor-esm';
const topology = '../../../src/integrations/mapshaper/topology/native';
afterEach(() => {
  vi.doUnmock(topology);
  vi.doUnmock(vendor);
});

it('shares a cold native load, retries a failed import and skips cancelled builds without detaching staged columns', async () => {
  const adapters = createDataAdapters();
  const details = { sourceId: 's', layerId: 'roads', name: 'roads' };
  const staged = stageGeoJSON(
    {
      type: 'LineString',
      coordinates: [
        [0, 0],
        [2, 3],
      ],
    },
    details,
  );
  const source = staged.layers[0];
  if (!staged.arcs || source.geometry_type !== 'polyline') throw new Error('Expected paths');
  const input = [{ layer: source, arcs: staged.arcs }];
  const bytes = staged.arcs.xx.byteLength;
  const failure = vi.fn(() => {
    throw new Error('First topology import failed');
  });
  vi.doMock(topology, failure);
  const failed = await Promise.allSettled([
    adapters.topology.build(input),
    adapters.topology.build(input),
  ]);
  expect(failed.map((item) => item.status)).toEqual(['rejected', 'rejected']);
  expect(failure).toHaveBeenCalledTimes(1);
  const gate = Promise.withResolvers<void>();
  const build = vi.fn(async (...args: Parameters<typeof adapters.topology.build>) => {
    const module =
      await vi.importActual<typeof import('../../../src/integrations/mapshaper/topology/native')>(
        topology,
      );
    return module.buildTopology(...args);
  });
  const retry = vi.fn(async () => {
    await gate.promise;
    return { buildTopology: build };
  });
  vi.doMock(topology, retry);
  const abort = new AbortController();
  const cancelled = adapters.topology.build(input, abort.signal);
  const active = adapters.topology.build(input);
  abort.abort();
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  gate.resolve();
  await expect(active).resolves.toMatchObject({ arcs: { nn: Uint32Array.of(2) } });
  expect(retry).toHaveBeenCalledTimes(1);
  expect(build).toHaveBeenCalledTimes(1);
  const project = await buildVectorDataset({
    id: 'test',
    name: 'test',
    info: {},
    staged: [staged],
    adapters,
  });
  expect(project.arcs?.xx).toEqual(staged.arcs.xx);
  expect(staged.arcs.xx.byteLength).toBe(bytes);
  expect(build).toHaveBeenCalledTimes(2);
  expect(retry).toHaveBeenCalledTimes(1);
});

it('keeps native table materialization, ready picks and topology building as distinct lazy operations', async () => {
  vi.resetModules();
  const requestVendor = vi.fn(async () => vi.importActual(vendor));
  const requestTopology = vi.fn(() => {
    throw new Error('Unexpected builder import');
  });
  vi.doMock(vendor, requestVendor);
  vi.doMock(topology, requestTopology);
  const { createDataAdapters: make } = await import('../../../src/runtime/plugins/data/adapters');
  const { stageGeoJSON: stage, buildVectorDataset: build } = await import(
    '../../../src/engine/data/vector'
  );
  const adapters = make();
  const arcs = createArcCollection(
    Uint32Array.of(5),
    Float64Array.of(0, 1, 1, 0, 0),
    Float64Array.of(0, 0, 1, 1, 0),
  );
  const shape = {
    featureOffsets: Uint32Array.of(0, 1),
    partOffsets: Uint32Array.of(0, 1),
    arcIds: Int32Array.of(~0),
  };
  const region = {
    id: 'ready',
    name: 'ready',
    sourceId: 's',
    layout: 'XY' as const,
    featureIds: ['parcel'],
    geometry_type: 'polygon' as const,
    shapes: shape,
  };
  const index = new DatasetSpatialIndex({
    kind: 'vector',
    id: 'ready',
    name: 'ready',
    info: {},
    layers: [region],
    arcs,
  });
  try {
    expect(index.pick(region, 0.25, 0.25, 0)).toMatchObject([{ row: 0, distance: 0 }]);
    expect(index.stats().changedRows).toBe(0);
    expect(requestVendor).not.toHaveBeenCalled();
    const station = stage(
      {
        type: 'Feature',
        properties: { name: 'station' },
        geometry: { type: 'Point', coordinates: [0, 0] },
      },
      { layerId: 'sensor', sourceId: 'sensor', name: 'sensor' },
    );
    const project = await build({ adapters, id: 's', name: 's', info: {}, staged: [station] });
    expect(project.layers[0].data!.getRecordAt(0)).toEqual({ name: 'station' });
    expect(requestVendor).toHaveBeenCalledTimes(1);
    expect(requestTopology).not.toHaveBeenCalled();
    expect(index.pick(region, 0.25, 0.25, 0)).toMatchObject([{ row: 0, distance: 0 }]);
    expect(requestTopology).not.toHaveBeenCalled();
  } finally {
    index.dispose();
  }
});
