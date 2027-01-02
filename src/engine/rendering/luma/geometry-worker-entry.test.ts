import { rebuildSpatial } from '../../../integrations/tasklane/spatial';
import { DatasetGeometryWorker } from '../../../integrations/tasklane/dataset-geometry';
import { buildDatasetGeometry, packDatasetGeometry, geometryJobBytes } from './dataset-geometry';
import { parcels } from '../../../../test/integration/rendering/device-probe';
import { DatasetSpatialIndex } from '../../query/spatial/dataset-index';
import { createArcCollection } from '../../../domain/data/arcs';
import type { DataLayer, VectorDataset } from '../../../domain/data/dataset';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { TaskHandler } from '@mapseekai/tasklane/host';
import { TasklaneTestWorker, flushTasks } from '../../../../test/utils/tasklane-worker';
import { type TaskHandle, packetByteLength } from '@mapseekai/tasklane';

import { collectTransferables } from '../../worker/transferables';
import { geometryBatchBytes, type GeometryBatchItem, GEOMETRY_BATCH_JOBS } from './geometry-batch';
import type { GeometryResult } from './geometry-packet';
import { buildGeometryPacket } from './geometry-packet';
import type { GeometryPacket } from './geometry-jobs';
import {
  createEmapWorkerRuntime,
  SessionOwner,
  taskValue,
} from '../../../integrations/tasklane/runtime';

const entry = vi.hoisted(() => ({
  port: {},
  spatial: undefined as TaskHandler<unknown, unknown> | undefined,
  geometry: undefined as TaskHandler<unknown, unknown> | undefined,
}));
vi.mock('@mapseekai/tasklane/host', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mapseekai/tasklane/host')>();
  return {
    ...actual,
    browserHost: () => entry.port,
    serve: (...args: Parameters<typeof actual.serve>) => {
      if (args[0] !== entry.port) return actual.serve(...args);
      entry.geometry = args[1].geometry;
      entry.spatial = args[1].spatial;
      return () => {};
    },
  };
});
let owner: SessionOwner;
let runtime: ReturnType<typeof createEmapWorkerRuntime>;

interface Response {
  result: GeometryResult;
  results: GeometryBatchItem[];
  cache: { bytes: number; entries: number; hits: number; misses: number };
  recycled: (Pick<GeometryPacket, 'coordinates' | 'offsets' | 'features'> & { index: number })[];
}

function submit(
  input: { packet?: GeometryPacket; packets?: GeometryPacket[]; retainSources?: string[] },
  signal?: AbortSignal,
) {
  const payload = { retainSources: [], ...input };
  const packets = input.packets ?? (input.packet ? [input.packet] : []);
  const bytes = geometryBatchBytes(packets.filter((item) => item.recycleInput));
  const task = owner.ensureSession().enqueue('geometry', {
    budget: {
      inputBytes: packetByteLength(payload),
      scratchBytes: 256 * 1024 ** 2,
      outputBytes: 256 * 1024 ** 2 + bytes,
    },
    signal,
    cancellation: 'terminate',
    prepare: () => ({ payload, transfer: collectTransferables(packets) }),
  }) as TaskHandle<Response>;
  return taskValue(task);
}

function packet(recycleInput = true): GeometryPacket & { recycleInput: boolean } {
  return {
    kind: 'path',
    coordinates: Float64Array.from([1, 2, 3, 4, 5, 2]),
    offsets: Uint32Array.from([0, 3]),
    features: Uint32Array.from([0, 1]),
    recycleInput,
  };
}
beforeAll(async () => {
  vi.stubGlobal('self', {});
  await import('./geometry-worker-entry');
});
beforeEach(() => {
  TasklaneTestWorker.instances = [];
  TasklaneTestWorker.handlers = { geometry: entry.geometry!, spatial: entry.spatial! };
  vi.stubGlobal('Worker', TasklaneTestWorker);
  runtime = createEmapWorkerRuntime({ sizes: { geometry: 1 } });
  owner = new SessionOwner('geometry', 'geometry.js', runtime);
});
afterEach(async () => {
  await owner.close();
  await runtime.dispose();
  await flushTasks();
  expect(runtime.stats.workers).toBe(0);
  expect(runtime.stats.leases).toBe(0);
  expect(runtime.stats.reserved).toMatchObject({
    inputBytes: 0,
    outputBytes: 0,
    cacheBytes: 0,
    scratchBytes: 0,
  });
  vi.unstubAllGlobals();
});
it('tessellates only owned chunk buffers and keeps the native arc snapshot attached', async () => {
  const { index, area, dataset } = parcels(2048);
  const layout = index.partition(area);
  const packer = new DatasetGeometryWorker();
  try {
    const input = packDatasetGeometry(dataset, area, layout, 1, { interleave: true }, true)!;
    const expected = buildDatasetGeometry(input);
    const output = await packer.pack(input, 2 * 1024 ** 2, new AbortController().signal);
    expect(input.coordinates.byteLength).toBe(0);
    expect(input.features.byteLength).toBe(0);
    expect(input.offsets.byteLength).toBe(0);
    expect(output).toEqual(expected);
    expect(dataset.arcs!.xx.length).toBeGreaterThan(0);
    expect(layout.order.length).toBe(2048);
  } finally {
    await packer.close();
    index.dispose();
  }
});

it('starts lazily, transfers real buffers twice through one session and reclaims each returned allocation', async () => {
  const input = packet();
  const expected = buildGeometryPacket(input);
  expect(TasklaneTestWorker.instances).toHaveLength(0);
  for (let i = 0; i < 2; i++) {
    const work = submit({ packet: input });
    await flushTasks();
    expect(input.coordinates.byteLength).toBe(0);
    const response = await work;
    expect(response.result.geometries).toEqual(expected.geometries);
    expect(response.recycled).toHaveLength(1);
    const [received] = response.recycled;
    expect(received.index).toBe(0);
    expect(geometryBatchBytes([{ ...input, ...received }])).toBe(64);
    expect(TasklaneTestWorker.instances[0].requests[i].payload.packet.coordinates.byteLength).toBe(
      0,
    );
    Object.assign(input, received);
  }
  expect(runtime.stats.completed).toBe(2);
  expect(TasklaneTestWorker.instances).toHaveLength(1);
});
it('reports errors by batch position and returns only opted-in transfers, even for invalid data', async () => {
  const failed = packet(),
    ordinary = packet(false),
    valid = packet();
  failed.coordinates[0] = NaN;
  const expected = buildGeometryPacket(valid);
  const { results, recycled } = await submit({ packets: [failed, ordinary, valid] });
  expect(results[0]).toEqual({ error: 'Non-finite geometry coordinate' });
  expect(results[1].result?.geometries).toEqual(expected.geometries);
  expect(results[2].result?.geometries).toEqual(expected.geometries);
  expect(recycled.map((r) => r.index)).toEqual([0, 2]);
  expect(recycled[0].coordinates[0]).toBeNaN();
  expect(recycled[1].coordinates).toEqual(Float64Array.of(1, 2, 3, 4, 5, 2));
  expect(recycled.map((r) => r.offsets.byteLength)).toEqual([8, 8]);
  expect(ordinary.offsets.byteLength).toBe(0);
});
it('returns valid empty packets and charges a single triangulation cache reservation until release', async () => {
  const input = {
    ...packet(),
    coordinates: new Float64Array(),
    offsets: Uint32Array.of(0),
    features: Uint32Array.of(0),
  };
  for (let i = 0; i < 2; i++) {
    const { result, recycled } = await submit({ packet: input });
    expect(result.geometries).toEqual([]);
    expect(recycled[0].offsets.byteLength).toBe(4);
    expect(recycled[0].features.byteLength).toBe(4);
    Object.assign(input, recycled[0]);
  }
  expect(runtime.diagnostics().pools.find((p) => p.name === 'geometry')).toMatchObject({
    cacheBytesPerWorker: 64 * 1024 ** 2,
    cacheUsedBytes: 64 * 1024 ** 2,
  });
  await owner.close();
  expect(runtime.stats.reserved.cacheBytes).toBe(0);
});
it('uses current screen and compact settings when preparing the same returned input', async () => {
  const input = packet();
  input.screen = {
    view: [16, -16, 0, 100],
    width: 100,
    height: 100,
    pixelRatio: 2,
    initialScale: 0,
    smallArcs: false,
    halfPixel: true,
    cull: false,
    padding: 8,
    revision: 0,
  };
  for (const scale of [16, 4]) {
    input.screen = { ...input.screen, view: [scale, -scale, 0, 100] };
    input.compactStroke = scale === 4;
    const expected = buildGeometryPacket(input),
      { result, recycled } = await submit({ packet: input });
    Object.assign(input, recycled[0]);
    expect(result.geometries).toEqual(expected.geometries);
    expect(result.screenStats).toEqual(expected.screenStats);
    expect(input.coordinates).toEqual(Float64Array.from([1, 2, 3, 4, 5, 2]));
  }
});
it('preserves single-item failure semantics and recovers with a new input', async () => {
  const invalid = packet();
  invalid.coordinates[0] = NaN;
  await expect(submit({ packet: invalid })).rejects.toThrow('Non-finite geometry coordinate');
  expect(invalid.offsets.byteLength).toBe(0);
  const fresh = packet();
  const { recycled } = await submit({ packet: fresh });
  expect(recycled[0].offsets.byteLength).toBe(8);
  expect(TasklaneTestWorker.instances).toHaveLength(1);
});
it('preserves shared backing storage and view offsets through input ownership transfers', async () => {
  const input = packet(),
    storage = new ArrayBuffer(64);
  input.coordinates = new Float64Array(storage, 0, 6);
  input.offsets = new Uint32Array(storage, 48, 2);
  input.features = new Uint32Array(storage, 56, 2);
  input.coordinates.set([1, 2, 3, 4, 5, 2]);
  input.offsets.set([0, 3]);
  input.features.set([0, 1]);
  const expected = buildGeometryPacket(input),
    { result, recycled } = await submit({ packet: input });
  Object.assign(input, recycled[0]);
  expect(result.geometries).toEqual(expected.geometries);
  expect(input.offsets.buffer).toBe(input.coordinates.buffer);
  expect(input.features.buffer).toBe(input.coordinates.buffer);
  expect(input.offsets.byteOffset).toBe(48);
  expect(input.features.byteOffset).toBe(56);
  expect(geometryBatchBytes([input])).toBe(64);
  expect(TasklaneTestWorker.instances[0].requests[0].context.outputLimit).toBe(
    256 * 1024 ** 2 + 64,
  );
});

it.each([0, GEOMETRY_BATCH_JOBS + 1])(
  'rejects a batch with %i items at the receiving entry',
  async (count) => {
    await expect(
      submit({ packets: Array.from({ length: count }, () => packet()) }),
    ).rejects.toThrow('batch length');
  },
);
it('rejects oversized batches before any rasterization and still accepts a valid submission', async () => {
  const oversized = packet();
  oversized.coordinates = new Float64Array(300000);
  await expect(submit({ packets: [oversized, packet()] })).rejects.toThrow('byte limit');
  expect((await submit({ packet: packet() })).result.geometries).toHaveLength(1);
});

it.each(['single', 'batch'])('drops late %s delivery after terminating its owner', async (kind) => {
  TasklaneTestWorker.handlers = {};
  const signal = new AbortController();
  const value = packet();
  const work = submit(kind === 'single' ? { packet: value } : { packets: [value] }, signal.signal);
  const rejected = expect(work).rejects.toMatchObject({ name: 'AbortError' });
  await flushTasks();
  const worker = TasklaneTestWorker.instances[0];
  const payload = worker.requests[0].payload;
  const late = entry.geometry!(payload, worker.requests[0].context);
  if (late instanceof Promise) throw new Error('Expected synchronous geometry task');
  worker.pending[0].resolve(late);
  signal.abort();
  await rejected;
  expect(value.offsets.byteLength).toBe(0);
  expect(runtime.stats.completed).toBe(0);
});
it.each(['crash', 'abort'])(
  'replaces the worker after %s and never recycles detached storage from the previous generation',
  async (failure) => {
    TasklaneTestWorker.handlers = {};
    const controller = new AbortController();
    const lost = packet();
    const work = submit({ packet: lost }, controller.signal);
    const rejected = expect(work).rejects.toMatchObject(
      failure === 'abort' ? { name: 'AbortError' } : { message: 'decode failure' },
    );
    await flushTasks();
    const old = TasklaneTestWorker.instances[0];
    if (failure === 'abort') controller.abort();
    else old.crash('decode failure');
    await rejected;
    expect(old.terminate).toHaveBeenCalledOnce();
    TasklaneTestWorker.handlers = { geometry: entry.geometry!, spatial: entry.spatial! };
    const fresh = packet();
    const expected = buildGeometryPacket(fresh);
    const result = await submit({ packet: fresh });
    expect(TasklaneTestWorker.instances).toHaveLength(2);
    expect(result.result.geometries).toEqual(expected.geometries);
    expect(result.recycled[0].coordinates.byteLength).toBe(48);
    expect(lost.coordinates.byteLength).toBe(0);
  },
);

it('retains only named sources and frees triangulations on a control message without another draw', async () => {
  const polygon = (): GeometryPacket => ({
    kind: 'fill',
    sourceId: 'lots',
    cacheKey: 'original',
    featureIds: Int32Array.of(7),
    coordinates: Float64Array.of(0, 0, 3, 0, 3, 3, 0, 3, 0, 0),
    offsets: Uint32Array.of(0, 5),
    features: Uint32Array.of(0, 1),
  });
  const first = await submit({ packet: polygon(), retainSources: ['lots'] });
  expect(first.result.geometries[0].count).toBe(6);
  expect(first.cache).toMatchObject({ misses: 1, entries: 1 });
  const second = await submit({ packet: polygon(), retainSources: ['lots'] });
  expect(second.cache.hits).toBe(1);
  expect(second.cache.bytes).toBeGreaterThan(0);
  const response = await submit({ retainSources: ['other'] });
  expect(response.cache).toMatchObject({ entries: 0, bytes: 0 });
  expect(TasklaneTestWorker.instances[0].requests[2].payload).toEqual({ retainSources: ['other'] });
});
it('closing a session rejects active delivery and leaves a borrowed runtime available', async () => {
  TasklaneTestWorker.handlers = {};
  const work = submit({ packet: packet() });
  const rejected = expect(work).rejects.toMatchObject({ name: 'AbortError' });
  await flushTasks();
  const session = owner.currentSession!;
  await owner.close();
  await rejected;
  expect(() =>
    session.enqueue('geometry', {
      budget: { inputBytes: 0, scratchBytes: 0, outputBytes: 0 },
      prepare: () => ({ payload: null }),
    }),
  ).toThrow();
  expect(runtime.stats.scopes).toBe(0);
  TasklaneTestWorker.handlers = { geometry: entry.geometry!, spatial: entry.spatial! };
  expect((await submit({ packet: packet() })).recycled).toHaveLength(1);
});

it('rebuilds shared arc groups and sparse row trees through the geometry session without detaching source columns', async () => {
  const arcs = createArcCollection(
    Uint32Array.of(2, 2),
    Float64Array.of(0, 1, 2, 3),
    Float64Array.of(0, 0, 1, 1),
  );
  const layer: DataLayer = {
    id: 'line',
    sourceId: 'source',
    name: 'line',
    layout: 'XY',
    geometry_type: 'polyline',
    featureIds: ['empty', 'a', 'b'],
    shapes: {
      featureOffsets: Uint32Array.of(0, 0, 1, 2),
      partOffsets: Uint32Array.of(0, 1, 2),
      arcIds: Int32Array.of(0, -2),
    },
  };
  const dataset: VectorDataset = {
    kind: 'vector',
    id: 'source',
    name: 'source',
    info: {},
    arcs,
    layers: [layer],
  };
  const index = new DatasetSpatialIndex(dataset);
  try {
    index.prebuild(layer, true);
    const task = index.prepareRebuild(rebuildSpatial);
    await task.ready;
    expect(task.publish()).toBe(true);
    expect(TasklaneTestWorker.instances).toHaveLength(1);
    expect(index.searchArcs([0, 0, 1, 1])).toEqual([0]);
    expect(index.search(layer, [0, 0, 1, 1])).toEqual([1]);
    expect(index.search(layer, [2, 0, 3, 1])).toEqual([2]);
    expect([...arcs.nn]).toEqual([2, 2]);
    expect([...layer.shapes.arcIds]).toEqual([0, -2]);
  } finally {
    index.dispose();
  }
});

it('reserves the task envelope even for a single point', async () => {
  const { index, area, dataset } = parcels(1);
  const worker = new DatasetGeometryWorker();
  try {
    const layout = index.partition(area);
    const layer = {
      ...area,
      geometry_type: 'point' as const,
      shapes: {
        featureOffsets: new Uint32Array([0, 1]),
        xx: new Float64Array([1]),
        yy: new Float64Array([2]),
      },
    };
    const bytes = geometryJobBytes(dataset, layer, layout, 0, {});
    const input = {
      coordinates: new Float64Array([1, 2]),
      offsets: new Uint32Array([0, 1]),
      features: new Uint32Array([0, 1]),
      point: true,
      fill: false,
      stroke: false,
      interleave: false,
      measured: false,
      track: true,
    };
    const expected = buildDatasetGeometry(input);
    expect(packetByteLength(expected)).toBeLessThanOrEqual(bytes);
    expect(await worker.pack(input, bytes, new AbortController().signal)).toEqual(expected);
  } finally {
    await worker.close();
    index.dispose();
  }
});
