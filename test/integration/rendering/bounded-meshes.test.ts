// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { GpuRenderer } from '../../../src/integrations/luma/gpu-renderer';
import { LumaDatasetPainter } from '../../../src/runtime/plugins/scene/luma-painter';
import { frameProbe } from './frame-probe';
import { createArcCollection, refreshArcBounds } from '../../../src/domain/data/arcs';
import type { DataLayer } from '../../../src/domain/data/dataset';
import { DatasetSpatialIndex } from '../../../src/engine/query/spatial/dataset-index';
import type { MeshStyle } from '../../../src/engine/rendering/luma/dataset-geometry';
import { DatasetMeshes } from '../../../src/engine/rendering/luma/dataset-meshes';
import { deviceProbe } from './device-probe';

const capacity = 65536;
function feature(size: number, ring = false) {
  const count = size + 1;
  const angle = (i: number) => ((i % size) / size) * Math.PI * 2;
  const arcs = createArcCollection(
    Uint32Array.of(count),
    Float64Array.from({ length: count }, (_, i) => (ring ? Math.cos(angle(i)) : i)),
    Float64Array.from({ length: count }, (_, i) => (ring ? Math.sin(angle(i)) : 0)),
  );
  const layer: DataLayer = {
    id: 'a',
    name: 'a',
    sourceId: 's',
    layout: 'XY',
    geometry_type: ring ? 'polygon' : 'polyline',
    featureIds: [88],
    shapes: {
      featureOffsets: Uint32Array.of(0, 1),
      partOffsets: Uint32Array.of(0, 1),
      arcIds: Int32Array.of(~0),
    },
  };
  const dataset = { id: 's', name: 's', kind: 'vector' as const, layers: [layer], arcs, info: {} };
  const index = new DatasetSpatialIndex(dataset);
  const device = deviceProbe();
  const cache = new DatasetMeshes(device.gpu);
  function draw(style: MeshStyle = {}) {
    cache.begin();
    try {
      return cache.get(index, layer, index.partition(layer, true), 0, style);
    } finally {
      cache.end();
    }
  }
  function change(offset: number) {
    arcs.yy[size - offset] += 1 / 16;
    refreshArcBounds(arcs, 0);
    index.update(dataset, { arcs: [0] });
  }
  function close() {
    cache.dispose();
    index.dispose();
    expect(device.gpu.stats.liveBufferBytes).toBe(0);
  }
  return { ...device, layer, index, cache, draw, change, close };
}

describe('a single feature spanning multiple device buffers', () => {
  it('submits only visible blocks, reuses them across pan and refreshes the extent of edited vertices', async () => {
    frameProbe();
    const size = capacity * 3;
    const { gpu, layer, index, drawMesh, createMesh, change, close } = feature(size);
    const create = vi.spyOn(GpuRenderer, 'create').mockResolvedValue(gpu);
    const painter = await LumaDatasetPainter.create(
      document.createElement('canvas'),
      'webgpu',
      vi.fn(),
      vi.fn(),
    );
    function ranges(left: number, bottom: number) {
      drawMesh.mockClear();
      const view = {
        box: [left, bottom, left + 20, bottom + 0.01] as const,
        width: 200,
        height: 100,
      };
      expect(painter.begin(view)).toBe(true);
      try {
        painter.draw(index, layer, view, { dash: [3, 1] });
      } finally {
        painter.end();
      }
      return drawMesh.mock.calls.flatMap(([mesh, , ranges], i) =>
        (ranges ?? [{ firstInstance: 0, count: mesh.count }]).map(
          (r: { firstInstance: number; count: number }) => [i, r.firstInstance, r.count],
        ),
      );
    }
    try {
      expect(ranges(20, 0)).toEqual([]);
      expect(gpu.drawImage).toHaveBeenCalledOnce();
      expect(createMesh).not.toHaveBeenCalled();
      expect(painter.stats().geometryPending).toBe(true);
      await vi.waitFor(() => expect(painter.stats().preparedBytes).toBeGreaterThan(0));
      for (let i = 0; i < 2; i++) {
        expect(ranges(20, 0)).toEqual([]);
        expect(createMesh).toHaveBeenCalledTimes(i + 1);
      }
      expect(ranges(20, 0)).toEqual([[2, capacity - 1024, 1024]]);
      expect(ranges(capacity - 10, 0)).toEqual([
        [1, capacity - 1024, 1024],
        [2, 0, 1024],
      ]);
      expect(createMesh).toHaveBeenCalledTimes(3);
      expect(painter.stats().geometryPending).toBe(false);
      change(capacity + 30);
      expect(ranges(size - capacity - 40, 0.055)).toEqual([[1, 0, 1024]]);
      expect(createMesh).toHaveBeenCalledTimes(3);
    } finally {
      create.mockRestore();
      painter.dispose();
      close();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      document.body.replaceChildren();
    }
  }, 15_000);
  it('pages a cold reverse arc in order, with at most one physical copy per buffer', async () => {
    const { gpu, layer, index, close, inputs } = feature(capacity * 3 + 13);
    const invalidate = vi.fn();
    const cache = new DatasetMeshes(gpu);
    const layout = index.partition(layer, true);
    const bounds = [0, -1, capacity * 4, 1] as const;
    const call = () => {
      cache.begin();
      try {
        return cache.visible(
          index,
          layer,
          layout,
          0,
          { dash: [3, 7] },
          bounds,
          invalidate,
          (error) => {
            throw error;
          },
        );
      } finally {
        cache.end();
      }
    };
    try {
      expect(call()).toBeUndefined();
      expect(call()).toBeUndefined();
      await vi.waitFor(() => expect(cache.stats().preparedBytes).toBeGreaterThan(0));
      expect(inputs).toHaveLength(0);
      let ready;
      for (let frame = 0; frame < 5 && !ready; frame++) {
        const start = cache.stats().initialBytes;
        ready = call();
        expect(cache.stats().initialBytes - start).toBeLessThanOrEqual(2 * 1024 ** 2);
      }
      expect(ready).toHaveLength(4);
      expect(inputs).toHaveLength(4);
      expect(invalidate).toHaveBeenCalled();
      expect(cache.stats()).toMatchObject({ preparedHits: 1, preparedBytes: 0 });
      for (let i = 1; i < inputs.length; i++)
        expect(inputs[i].vertices.subarray(0, 21)).toEqual(inputs[i - 1].vertices.slice(-21));
    } finally {
      cache.dispose();
      close();
    }
  });
  it('preserves reverse arc distance, both neighboring joins and one stable selection', () => {
    const size = 4 * capacity + 23;
    const { draw, inputs, layer, index, close } = feature(size);
    const meshes = draw({ dash: [3, 9] });
    expect(meshes.map((mesh) => mesh.count)).toEqual([capacity, capacity, capacity, capacity, 23]);
    expect(index.search(layer, [1, -1, size - 1, 1])).toEqual([0]);
    for (const [i, buffer] of inputs.entries()) {
      expect(buffer.vertices.length).toBe((buffer.count + 3) * 7);
      expect(buffer.memberRanges).toEqual(Uint32Array.of(0, 0, buffer.count));
      expect(buffer.segmentCount).toBe(buffer.count);
      expect(buffer.vertices[7]).toBe(size - i * capacity);
      expect(buffer.vertices[11]).toBe(i * capacity);
      if (i) expect(buffer.vertices.subarray(0, 21)).toEqual(inputs[i - 1].vertices.slice(-21));
    }
    close();
  });
  it('updates both overlapping windows at a seam without replacing distant meshes', () => {
    const { draw, change, writes, close } = feature(3 * capacity + 10);
    const previous = draw();
    writes.mockClear();
    change(capacity);
    const next = draw();
    expect(writes.mock.calls.map(([data]) => data.byteLength)).toEqual([4, 4]);
    for (const [i, mesh] of next.entries()) expect(mesh).toBe(previous[i]);
    close();
  });
  it('remaps complete triangles to device-sized indices and retains unchanged 16-bit buffers', () => {
    const size = 22500;
    const { draw, inputs, close, writes, change } = feature(size, true);
    const style = { stroke: 'none' };
    const meshes = draw(style);
    expect(meshes.map((m) => m.indexBytes)).toEqual([2, 2]);
    expect(meshes.reduce((n, m) => n + m.count / 3, 0)).toBe(size - 2);
    for (const buffer of inputs) {
      expect(buffer.count % 3).toBe(0);
      expect(buffer.indices?.every((id) => id * 4 < buffer.vertices.length)).toBe(true);
    }
    writes.mockClear();
    change(3);
    const next = draw(style);
    expect(
      writes.mock.calls.every(
        ([data, offset]) => data.byteLength % 4 === 0 && (offset ?? 0) % 4 === 0,
      ),
    ).toBe(true);
    for (const [i, m] of next.entries())
      if (m.count === meshes[i].count && m.bytes === meshes[i].bytes) expect(m).toBe(meshes[i]);
    close();
  });
  it('aligns the first changed 16-bit index and zero-pads the end of an odd triangle', () => {
    const { gpu, writes } = deviceProbe();
    const old = {
      kind: 'fill' as const,
      vertices: new Float32Array(16),
      indices: Uint16Array.of(0, 1, 2, 0, 2, 3, 1, 2, 0),
      count: 9,
    };
    const mesh = gpu.createMesh(old)!;
    writes.mockClear();
    const unchanged = { ...old, indices: old.indices.slice() };
    expect(gpu.updateMesh(mesh, old, unchanged)).toBe(0);
    const next = { ...old, indices: Uint16Array.of(0, 1, 2, 0, 2, 3, 1, 0, 3) };
    expect(gpu.updateMesh(mesh, old, next)).toBe(8);
    expect(writes.mock.calls).toEqual([[Uint16Array.of(1, 0, 3, 0), 12]]);
    gpu.destroyMesh(mesh);
  });
  it('falls back to a new device allocation after a failed partial write', () => {
    const { draw, writes, change, close, cache, destroy } = feature(capacity + 3000);
    const old = draw();
    change(100);
    writes.mockImplementationOnce(() => {
      throw new Error('driver rejected range');
    });
    const retry = draw();
    expect(retry[0]).not.toBe(old[0]);
    expect(retry[1]).toBe(old[1]);
    expect(cache.stats()).toMatchObject({
      reallocations: 1,
      reallocationReasons: { writeFailed: 1 },
    });
    expect(destroy).toHaveBeenCalledExactlyOnceWith(old[0]);
    expect(draw()).toBe(retry);
    close();
  });
  it('accounts for ordered triangles independently of invisible path windows', () => {
    const size = 23000;
    const { draw, inputs, close } = feature(size, true);
    const meshes = draw({ interleave: true });
    expect(meshes).toHaveLength(2);
    expect(meshes.reduce((n, m) => n + (m.polygon?.segments ?? 0), 0)).toBe(size);
    expect(meshes.reduce((n, m) => n + (m.polygon?.triangles ?? 0), 0)).toBe(size - 2);
    expect(meshes[0].polygon?.segments).toBe(0);
    expect(inputs[0].vertices.slice(-21)).toEqual(inputs[1].vertices.subarray(0, 21));
    close();
  });
});
