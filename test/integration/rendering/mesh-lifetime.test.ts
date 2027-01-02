import { it, expect, describe, vi } from 'vitest';
import { GpuRenderer } from '../../../src/integrations/luma/gpu-renderer';
import { DatasetMeshes } from '../../../src/engine/rendering/luma/dataset-meshes';
import type { DatasetStyle } from '../../../src/engine/rendering/geometry/dataset-painter';
import { DatasetSpatialIndex } from '../../../src/engine/query/spatial/dataset-index';
import type { DataLayer } from '../../../src/domain/data/dataset';
import { createArcCollection, refreshArcBounds } from '../../../src/domain/data/arcs';
import { deviceProbe, parcels } from './device-probe';
import { ComputeMemory } from '../../../src/engine/compute/memory';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { nodeEndpoint } from '@mapseekai/tasklane/node';
import { createWorkerRuntime } from '@mapseekai/tasklane';
import { build } from 'esbuild';
import { DatasetGeometryWorker } from '../../../src/integrations/tasklane/dataset-geometry';

function setup(rows = 2, budget?: number, localUploads = true) {
  const shape = parcels(rows, { localUploads });
  const device = deviceProbe();
  const cache = new DatasetMeshes(device.gpu, budget);
  const { index, area } = shape;
  const get = (style: DatasetStyle = {}, id = 0, ordered = true) =>
    cache.get(index, area, index.partition(area, ordered), id, style);
  const frame = (style: DatasetStyle = {}, id = 0) => {
    cache.begin();
    try {
      return get(style, id);
    } finally {
      cache.end();
    }
  };
  return { ...shape, ...device, cache, get, frame };
}
describe('native resident mesh ownership', () => {
  it('defers speculative work after a slow frame and always fills current demand from the committed version', async () => {
    const { cache, index, area } = setup(2048);
    const layout = index.partition(area);
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      cache.begin();
      cache.get(index, area, layout, 0, {});
      now.mockReturnValue(8);
      await cache.prefetch(index, area, layout, [0, 0, 2048, 1], {});
      expect(cache.stats()).toMatchObject({ foregroundFallbacks: 1, preparedBytes: 0 });
      expect(cache.get(index, area, layout, 1, {})).toHaveLength(2);
      cache.end();
    } finally {
      now.mockRestore();
      cache.dispose();
      index.dispose();
    }
  });
  it('promotes a native job produced by a physical geometry worker, releasing its session and both reservations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'emap-mesh-job-'));
    const outfile = join(dir, 'worker.mjs');
    const runtime = createWorkerRuntime({
      pools: {
        geometry: {
          size: 1,
          cacheEntries: 1,
          cacheBytes: 0,
          allowHardCancel: true,
          factory: () => nodeEndpoint(new Worker(outfile)),
        },
      },
    });
    const pool = new DatasetGeometryWorker(runtime);
    const { index, area, gpu, dataset, createMesh } = setup(2048);
    const memory = new ComputeMemory(64 * 1024 ** 2);
    const meshes = new DatasetMeshes(gpu, undefined, memory, (packet, bytes, signal) =>
      pool.pack(packet, bytes, signal),
    );
    try {
      await build({
        entryPoints: ['test/fixtures/compute/mesh-worker.ts'],
        outfile,
        platform: 'node',
        format: 'esm',
        bundle: true,
      });
      const layout = index.partition(area);
      meshes.begin();
      meshes.get(index, area, layout, 0, {});
      meshes.end();
      await meshes.prefetch(index, area, layout, [1000, 0, 1600, 1], {});
      expect(meshes.stats().preparedBytes).toBeGreaterThan(0);
      expect(createMesh).toHaveBeenCalledTimes(2);
      expect(runtime.stats.workers).toBe(1);
      expect(dataset.arcs!.xx.byteLength).toBeGreaterThan(0);
      meshes.begin();
      meshes.get(index, area, layout, 1, {});
      expect(meshes.stats().preparedHits).toBe(1);
      expect(meshes.stats().largestScheduledUpload).toBeLessThanOrEqual(2 * 1024 ** 2);
      meshes.end();
    } finally {
      meshes.dispose();
      index.dispose();
      await pool.close();
      await runtime.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
    expect(runtime.stats).toMatchObject({
      workers: 0,
      leases: 0,
      reserved: { inputBytes: 0, scratchBytes: 0, outputBytes: 0 },
    });
    expect(memory.stats.used).toBe(0);
  });
  it('rejects over-budget jobs before packing and rolls back partial GPU allocation', async () => {
    const { index, area, gpu, createMesh } = setup(8);
    const layout = index.partition(area);
    const memory = new ComputeMemory(16);
    const cache = new DatasetMeshes(gpu, undefined, memory);
    await cache.prefetch(index, area, layout, [0, 0, 8, 1], {});
    expect(cache.stats().preparedBytes).toBe(0);
    cache.begin();
    expect(() => cache.get(index, area, layout, 0, {})).toThrow(RangeError);
    expect(createMesh).not.toHaveBeenCalled();
    cache.end();
    expect(memory.stats.used).toBe(0);
    cache.dispose();
    const shared = new ComputeMemory(1 << 20);
    const second = new DatasetMeshes(gpu, undefined, shared);
    const upload = createMesh.getMockImplementation()!;
    createMesh.mockImplementationOnce(upload).mockReturnValueOnce(null);
    second.begin();
    expect(() => second.get(index, area, layout, 0, {})).toThrow('Device unavailable');
    second.end();
    expect(shared.stats.used).toBe(0);
    expect(gpu.stats.liveBufferBytes).toBe(0);
    second.dispose();
    index.dispose();
  });
  it('discards an offscreen CPU result on a camera change and never allocates hidden device storage', async () => {
    const { area, cache, index, createMesh } = setup(3072);
    const layout = index.partition(area);
    cache.begin();
    cache.get(index, area, layout, 0, {});
    cache.end();
    const old = cache.prefetch(index, area, layout, [1024, 0, 2047, 1], {});
    const latest = cache.prefetch(index, area, layout, [2049, 0, 3072, 1], {});
    await Promise.all([old, latest]);
    expect(cache.stats()).toMatchObject({ cancelledJobs: 1, preparedHits: 0 });
    expect(cache.stats().preparedBytes).toBeGreaterThan(0);
    expect(createMesh).toHaveBeenCalledTimes(2);
    cache.begin();
    cache.get(index, area, layout, 2, {});
    expect(cache.stats()).toMatchObject({ preparedHits: 1, preparedBytes: 0 });
    cache.end();
    cache.dispose();
    index.dispose();
  });
  it('promotes prepared chunks on demand and cancels late work without touching the device', async () => {
    const { index, area, cache, frame, createMesh, dataset } = setup(3072);
    const layout = index.partition(area);
    const bounds = [0, 0, 3072, 1] as const;
    frame();
    await cache.prefetch(index, area, layout, bounds, {});
    expect(createMesh).toHaveBeenCalledTimes(2);
    frame({}, 1);
    expect(cache.stats().preparedHits).toBe(1);
    const pending = cache.prefetch(index, area, layout, bounds, {});
    index.update(dataset, { rows: new Map([[area.id, [2049]]]) });
    await pending;
    expect(cache.stats().cancelledJobs).toBe(1);
    expect(createMesh).toHaveBeenCalledTimes(4);
    const late = cache.prefetch(index, area, layout, bounds, {});
    cache.dispose();
    await late;
    expect(cache.stats()).toMatchObject({ cancelledJobs: 2, preparedBytes: 0 });
  });
  it('accounts CPU and device storage until eviction and frame submission', () => {
    const { index, area, gpu } = setup();
    const memory = new ComputeMemory(1 << 20);
    const meshes = new DatasetMeshes(gpu, undefined, memory);
    meshes.begin();
    meshes.get(index, area, index.partition(area), 0, {});
    expect(memory.stats.owners.device).toBe(gpu.stats.liveBufferBytes);
    expect(memory.stats.owners.geometry).toBeGreaterThan(0);
    index.clear();
    expect(memory.stats.owners.device).toBeGreaterThan(0);
    meshes.end();
    expect(memory.stats.used).toBe(0);
    meshes.dispose();
  });
  it('retriangulates only the shared edge owners and preserves neighboring feature data', () => {
    const { cache, frame, arcs, dataset, index, inputs } = setup(128);
    frame();
    const original = inputs.map((buffer) => buffer.vertices.slice());
    arcs.yy[arcs.ii[64] + 1] += 0.125;
    refreshArcBounds(arcs, 64);
    index.update(dataset, { arcs: [64] });
    frame();
    expect(cache.stats().rebuiltRows).toBe(2);
    const full = setup(128);
    full.arcs.yy[full.arcs.ii[64] + 1] += 0.125;
    refreshArcBounds(full.arcs, 64);
    full.frame();
    expect(inputs.map((g) => g.vertices)).toEqual(full.inputs.map((g) => g.vertices));
    expect(inputs[0].vertices).not.toEqual(original[0]);
    cache.dispose();
    full.cache.dispose();
  });
  it('retires a partially written row and replaces it with the current chunk after a device failure', () => {
    const { cache, frame, index, dataset, arcs, update, destroy } = setup(64);
    const first = frame();
    arcs.yy[arcs.ii[11] + 1] += 0.125;
    refreshArcBounds(arcs, 11);
    index.update(dataset, { arcs: [11] });
    update.mockReturnValueOnce(4).mockImplementationOnce(() => {
      throw new Error('partial write');
    });
    const next = frame();
    expect(next[0]).not.toBe(first[0]);
    expect(destroy).toHaveBeenCalledTimes(2);
    expect(frame()).toBe(next);
    cache.dispose();
    index.dispose();
  });
  it('uploads only a moved solid vertex while retaining the measured suffix for dashes and arrows', () => {
    const size = 65537;
    const arcs = createArcCollection(
      Uint32Array.of(size),
      Float64Array.from({ length: size }, (_, i) => i),
      new Float64Array(size),
    );
    const line: DataLayer = {
      id: 'trunk',
      name: 'trunk',
      sourceId: 'roads',
      layout: 'XY',
      geometry_type: 'polyline',
      featureIds: [55],
      shapes: {
        featureOffsets: Uint32Array.of(0, 1),
        partOffsets: Uint32Array.of(0, 1),
        arcIds: Int32Array.of(0),
      },
    };
    const dataset = {
      kind: 'vector' as const,
      id: 'main',
      name: 'routes',
      arcs,
      layers: [line],
      info: {},
    };
    const index = new DatasetSpatialIndex(dataset);
    const { gpu, inputs, writes } = deviceProbe();
    const cache = new DatasetMeshes(gpu);
    const solid = () =>
      cache.get(index, line, index.partition(line, false), 0, { stroke: '#3399ee' });
    const measured = (style: DatasetStyle) =>
      cache.get(index, line, index.partition(line, true), 0, style);
    const dash = { dash: [8, 4] };
    cache.begin();
    const base = solid();
    const overlay = measured(dash);
    cache.end();
    expect(base).not.toBe(overlay);
    const retained = cache.stats().initialBytes;
    cache.begin();
    expect(solid()[0]).toBe(base[0]);
    expect(measured({ arrow: { size: 5, spacing: 40 } })[0]).toBe(overlay[0]);
    cache.end();
    expect(cache.stats().initialBytes).toBe(retained);
    expect(writes).toHaveBeenCalledTimes(2);
    writes.mockClear();
    const at = (size - 1) / 2;
    arcs.yy[at] = 0.75;
    refreshArcBounds(arcs, 0);
    index.update(dataset, { arcs: [0] });
    cache.begin();
    expect(solid()[0]).toBe(base[0]);
    const bytes = cache.stats().rangeBytes;
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThanOrEqual(16);
    expect(measured(dash)[0]).toBe(overlay[0]);
    expect(cache.stats().rangeBytes - bytes).toBeGreaterThan(500_000);
    expect(writes).toHaveBeenCalledTimes(2);
    expect(inputs[0].count).toBe(size - 1);
    cache.end();
    cache.begin();
    expect(solid()[0]).toBe(base[0]);
    cache.end();
    expect(cache.stats().chunks).toBe(1);
    cache.dispose();
    index.dispose();
    expect(gpu.stats.liveBufferBytes).toBe(0);
  });
  it('keeps opaque and patterned overlays in the same partition independently resident', () => {
    const { cache, get, index, inputs } = setup();
    cache.begin();
    const solid = get({});
    const dashed = get({ dash: [5, 2] });
    cache.end();
    expect(inputs.length).toBe(4);
    expect(inputs[1].vertices).not.toEqual(inputs[3].vertices);
    cache.begin();
    expect(get({ opacity: 0.6 })).toBe(solid);
    expect(get({ arrow: { size: 3, spacing: 10 } })).toBe(dashed);
    cache.end();
    expect(cache.stats()).toMatchObject({ builds: 2, hits: 2, chunks: 2 });
    index.dispose();
    expect(cache.stats().residentBytes).toBe(0);
    cache.dispose();
  });
  it.each(['dispose', 'evict', 'unload', 'reset'] as const)(
    'releases remaining vertex, index and path buffers after a destroy failure on %s',
    (action) => {
      const { frame, cache, index, dataset, released, destroy, gpu } = setup(
        2,
        action === 'evict' ? 0 : undefined,
      );
      const unsubscribe = vi.fn();
      const subscribe = index.subscribe.bind(index);
      vi.spyOn(index, 'subscribe').mockImplementation((fn) => {
        const off = subscribe(fn);
        return () => {
          unsubscribe();
          off();
        };
      });
      const failure = new Error('first buffer could not close');
      released.mockImplementationOnce(() => {
        throw failure;
      });
      const close = () => {
        if (action === 'evict') frame();
        else {
          frame();
          if (action === 'dispose') cache.dispose();
          else if (action === 'reset') index.update(dataset);
          else {
            cache.begin();
            cache.end();
          }
        }
      };
      expect(close).toThrow(expect.objectContaining({ errors: [failure] }));
      expect(destroy).toHaveBeenCalledTimes(2);
      expect(released.mock.calls.flat().sort()).toEqual([1, 2, 3]);
      expect(gpu.stats.liveBufferBytes).toBe(0);
      expect(cache.stats()).toMatchObject({ chunks: 0, residentBytes: 0 });
      cache.dispose();
      cache.dispose();
      index.dispose();
      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(destroy).toHaveBeenCalledTimes(2);
    },
  );
  it('reports every independent retirement error without retaining a device handle for a second attempt', () => {
    const { cache, frame, released, gpu } = setup();
    frame();
    const first = new Error('fill'),
      second = new Error('line');
    released
      .mockImplementationOnce(() => {
        throw first;
      })
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw second;
      });
    expect(() => cache.dispose()).toThrow(AggregateError);
    expect(released).toHaveBeenCalledTimes(3);
    expect(gpu.stats.liveBufferBytes).toBe(0);
    cache.dispose();
    expect(released).toHaveBeenCalledTimes(3);
  });
  it.each(['no device', 'throwing upload'] as const)(
    'rolls back a complete polygon when its second mesh fails via %s',
    (reason) => {
      const { cache, frame, createMesh, gpu, destroy } = setup();
      createMesh
        .mockImplementationOnce((g) => GpuRenderer.prototype.createMesh.call(gpu, g))
        .mockImplementationOnce(() => {
          if (reason === 'no device') return null;
          throw new Error('device upload failed');
        });
      expect(() => frame()).toThrow(/device/i);
      expect(cache.stats()).toMatchObject({ chunks: 0, residentBytes: 0, hits: 0 });
      expect(destroy).toHaveBeenCalledOnce();
      expect(gpu.stats.liveBufferBytes).toBe(0);
      const retry = frame();
      expect(retry.map((m) => m.kind)).toEqual(['fill', 'path']);
      expect(frame()).toBe(retry);
      expect(cache.stats()).toMatchObject({ chunks: 1, builds: 2, hits: 1 });
      cache.dispose();
      expect(gpu.stats.liveBufferBytes).toBe(0);
    },
  );
  it.each([0, 1, 1024, 1024 * 1024])(
    'bounds the LRU at %i bytes without retiring any command before submission',
    (budget) => {
      const { cache, get, destroy, gpu, index, area } = setup(3100, budget);
      const layout = index.partition(area);
      cache.begin();
      const order = [0, 1, 2, 3];
      const draw = order.map((id) => get({}, id));
      expect(destroy).not.toHaveBeenCalled();
      expect(draw.flat()).toHaveLength(8);
      expect(layout.offsets).toEqual(Uint32Array.of(0, 1024, 2048, 3072, 3100));
      const peak = cache.stats().residentBytes;
      expect(peak).toBe(draw.flat().reduce((total, mesh) => total + mesh.bytes, 0));
      cache.end();
      expect(cache.stats().residentBytes).toBeLessThanOrEqual(budget);
      expect(cache.stats().peakResidentBytes).toBe(peak);
      expect(cache.stats().evictions).toBe(budget < peak ? 4 : 0);
      expect(gpu.stats.liveBufferBytes).toBe(cache.stats().residentBytes);
      cache.dispose();
      expect(destroy).toHaveBeenCalledTimes(8);
      expect(gpu.stats.liveBufferBytes).toBe(0);
    },
  );
  it('retains the most recently painted partition and discards the oldest, independent of chunk ID', () => {
    const measure = setup(2048),
      budget = measure.frame().reduce((n, m) => n + m.bytes, 0);
    measure.cache.dispose();
    const { get, cache, destroy } = setup(2048, budget);
    cache.begin();
    const a = get({}, 0),
      b = get({}, 1);
    expect(get({}, 0)).toBe(a);
    cache.end();
    expect(cache.stats()).toMatchObject({ hits: 1, chunks: 1, evictions: 1 });
    expect(destroy.mock.calls.flat()).toEqual(b);
    cache.begin();
    expect(get({}, 0)).toBe(a);
    expect(get({}, 1)).not.toBe(b);
    cache.end();
    cache.dispose();
  });
  it.each([
    { fill: '#112233' },
    { stroke: '#223344' },
    { opacity: 0.1 },
    { strokeWidth: 8 },
    { dash: [3, 2] },
    { join: 'bevel' as const },
    { cap: 'square' as const },
    { arrow: { spacing: 12, size: 5 } },
  ])('leaves resident geometry intact for paint-only %j', (style) => {
    const { cache, frame, update, createMesh, destroy } = setup();
    const before = frame('dash' in style || 'arrow' in style ? { dash: [5, 1] } : {});
    expect(frame(style)).toBe(before);
    expect(createMesh).toHaveBeenCalledTimes(2);
    expect(cache.stats()).toMatchObject({ hits: 1, builds: 1, rangeBytes: 0 });
    expect(update).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    cache.dispose();
    expect(destroy).toHaveBeenCalledTimes(2);
  });
  it.each([
    { fill: 'none' },
    { stroke: 'none' },
    { strokeWidth: 0 },
    { threshold: 1 },
    { geometryGeneration: 2 },
  ])(
    'replaces dependent geometry for %j and retires the previous fill and stroke only after submission',
    (style) => {
      const { cache, get, frame, destroy } = setup();
      const old = frame();
      cache.begin();
      const next = get(style);
      expect(next).not.toBe(old);
      expect(next.map((m) => m.kind)).toEqual(
        'fill' in style
          ? ['path']
          : 'stroke' in style || 'strokeWidth' in style
            ? ['fill']
            : ['fill', 'path'],
      );
      expect(destroy).not.toHaveBeenCalled();
      cache.end();
      expect(destroy.mock.calls.flat()).toEqual(old);
      expect(frame(style)).toBe(next);
      cache.dispose();
    },
  );
  it('rebuilds a mutable row predicate and row list without replaying cached excluded members', () => {
    const { cache, get, frame, inputs, destroy } = setup();
    const hot = frame();
    const rows = [1];
    let selected = 0;
    const filter = vi.fn((row: number) => row === selected);
    for (const style of [{ rows }, { filter }]) {
      cache.begin();
      selected = 0;
      rows[0] = 1;
      const before = get(style);
      selected = 1;
      rows[0] = 0;
      const after = get(style);
      expect(before[0].count).toBe(6);
      expect(after[0].count).toBe(6);
      expect(inputs.at(-4)!.vertices).not.toEqual(inputs.at(-2)!.vertices);
      expect(destroy.mock.calls.flat()).not.toContain(after[0]);
      cache.end();
      expect(cache.stats().residentBytes).toBe(0);
    }
    expect(filter.mock.calls.flat()).toEqual([0, 1, 0, 1]);
    expect(frame()[0].count).toBe(hot[0].count);
    expect(cache.stats()).toMatchObject({ builds: 6, hits: 0 });
    cache.dispose();
  });
  it('never publishes geometry if its dataset generation changes during preparation', () => {
    const { cache, frame, index, dataset, createMesh } = setup();
    const filter = vi
      .fn(() => true)
      .mockImplementationOnce(() => {
        index.update(dataset);
        return true;
      });
    expect(frame({ filter })).toEqual([]);
    expect(createMesh).not.toHaveBeenCalled();
    expect(cache.stats()).toMatchObject({ discarded: 1, residentBytes: 0, chunks: 0 });
    expect(frame()).toHaveLength(2);
    cache.dispose();
  });
  it.each([true, false])(
    'invalidates only affected shared partitions and preserves the distant packet with local uploads %s',
    (local) => {
      const { cache, frame, arcs, dataset, index, update, destroy, area } = setup(
        2050,
        undefined,
        local,
      );
      const layout = index.partition(area);
      const edge = 1024;
      const first = [...layout.versions];
      cache.begin();
      const before = [0, 1, 2].map((i) => cache.get(index, area, layout, i, {}));
      cache.end();
      arcs.xx[arcs.ii[edge]] += 0.125;
      refreshArcBounds(arcs, edge);
      index.update(dataset, { arcs: [edge] });
      expect([...layout.versions].map((v, i) => v !== first[i])).toEqual([true, true, false]);
      cache.begin();
      const after = [0, 1, 2].map((i) => cache.get(index, area, layout, i, {}));
      expect(after[2]).toBe(before[2]);
      expect(destroy).not.toHaveBeenCalled();
      cache.end();
      expect(update).toHaveBeenCalledTimes(local ? 4 : 0);
      if (!local) expect(destroy).toHaveBeenCalledTimes(4);
      expect(cache.stats()).toMatchObject({ builds: 5, hits: 1, chunks: 3 });
      expect(frame({ fill: 'none' })).toHaveLength(1);
      cache.dispose();
    },
  );
});
