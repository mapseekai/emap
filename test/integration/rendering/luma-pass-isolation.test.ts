// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { GpuRenderer } from '../../../src/integrations/luma/gpu-renderer';
import { LumaDatasetPainter } from '../../../src/runtime/plugins/scene/luma-painter';
import { GpuColors } from '../../../src/integrations/luma/colors';
import { Scene, type SceneFrame } from '../../../src/engine/rendering/scene/scene';
import type {
  DatasetView,
  DatasetStyle,
} from '../../../src/engine/rendering/geometry/dataset-painter';
import { frameProbe } from './frame-probe';
import { parcels, deviceProbe } from './device-probe';
import { refreshArcBounds } from '../../../src/domain/data/arcs';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});
const box: DatasetView = { box: [0, 0, 2, 1], height: 100, width: 200 };
async function fixture(renderer: 'webgl2' | 'webgpu' = 'webgpu', budget?: number) {
  const now = vi.spyOn(performance, 'now').mockReturnValue(0);
  const { container } = frameProbe();
  const port = deviceProbe();
  const { index, area, borders, arcs, dataset } = parcels();
  const invalidate = vi.fn(),
    report = vi.fn();
  const create = vi.spyOn(GpuRenderer, 'create').mockResolvedValue(port.gpu);
  const scene = new Scene(
    container,
    renderer,
    invalidate,
    report,
    LumaDatasetPainter.create,
    undefined,
    budget,
  );
  await scene.initialize();
  const camera: SceneFrame = {
    ...box,
    pixelRatio: 2,
    layers: [
      {
        index,
        layer: area,
        spec: {
          id: 'area',
          type: 'fill',
          source: 'parcels',
          paint: {
            'fill-color': '#113322',
            'fill-opacity': 0.55,
            'line-width': 2,
            'line-color': '#ffffff',
          },
        },
      },
      {
        index,
        layer: borders,
        spec: {
          id: 'roads',
          type: 'line',
          source: 'parcels',
          paint: { 'line-color': '#993300', 'line-width': 5, 'line-opacity': 0.65 },
        },
      },
    ],
  };
  return {
    now,
    scene,
    frame: camera,
    port,
    create,
    container,
    index,
    area,
    borders,
    arcs,
    dataset,
    invalidate,
    report,
  };
}

describe.each(['webgl2', 'webgpu'] as const)('%s native dataset command passes', (renderer) => {
  it('draws tiny uncached layers after pipeline setup without retaining their buffers', async () => {
    const { now, scene, port, frame, index } = await fixture(renderer, 1);
    const draw = port.drawMesh.getMockImplementation();
    port.drawMesh.mockImplementation((...args) => {
      now.mockReturnValue(8);
      return draw?.(...args);
    });
    try {
      scene.render(frame);
      expect(port.drawMesh).toHaveBeenCalledTimes(3);
      expect(port.drawImage).not.toHaveBeenCalled();
      expect(scene.stats()).toMatchObject({ residentBytes: 0, geometryPending: false });
    } finally {
      scene.dispose();
      index.dispose();
    }
  });

  it('retains the first layer and paints the next layer through the fallback when the frame budget expires', async () => {
    const { now, scene, port, frame, index, invalidate } = await fixture(renderer);
    const draw = port.drawMesh.getMockImplementation();
    port.drawMesh.mockImplementation((...args) => {
      now.mockReturnValue(8);
      return draw?.(...args);
    });
    try {
      scene.render(frame);
      expect(port.drawMesh.mock.calls.map(([mesh]) => mesh.kind)).toEqual(['fill', 'path']);
      expect(port.drawImage).toHaveBeenCalledOnce();
      expect(scene.stats()).toMatchObject({ foregroundFallbacks: 1 });
      const hits = scene.queryPixel(50, 50);
      expect(hits).toHaveLength(1);
      await vi.waitFor(() => expect(invalidate).toHaveBeenCalled());
      expect(scene.queryPixel(50, 50)).toEqual(hits);
      expect(port.drawImage.mock.invocationCallOrder[0]).toBeGreaterThan(
        port.drawMesh.mock.invocationCallOrder[1],
      );
    } finally {
      scene.dispose();
      index.dispose();
    }
  });
  it.each(['native', 'replacement'])(
    'keeps the first %s recovery frame on the device even after the draw deadline',
    async (mode) => {
      const { scene, frame, port, now, index, create } = await fixture(renderer);
      try {
        scene.render(frame);
        const restored = mode === 'native' ? port : deviceProbe();
        if (mode === 'native') create.mock.calls[0][1]();
        else {
          create.mockResolvedValueOnce(restored.gpu);
          await scene.recoverDevice();
        }
        restored.drawMesh.mockClear();
        const draw = restored.drawMesh.getMockImplementation();
        restored.drawMesh.mockImplementation((...args) => {
          now.mockReturnValue(8);
          return draw?.(...args);
        });
        expect(scene.queryPixel(50, 50)).toEqual([]);
        expect(scene.render(frame)).toBe(true);
        expect(restored.drawImage).not.toHaveBeenCalled();
        expect(restored.drawMesh.mock.calls.map(([mesh]) => mesh.kind)).toEqual([
          'fill',
          'path',
          'path',
        ]);
        expect(scene.queryPixel(50, 50)).toHaveLength(1);
        expect(scene.render(frame)).toBe(true);
        expect(scene.queryPixel(50, 50)).toHaveLength(1);
        expect(scene.stats()).toMatchObject({ foregroundFallbacks: 0 });
        const fresh = parcels();
        try {
          now.mockReturnValue(0);
          const layers = frame.layers.map((layer) => ({
            ...layer,
            index: fresh.index,
            layer: layer.spec.type === 'fill' ? fresh.area : fresh.borders,
          }));
          expect(scene.render({ ...frame, layers })).toBe(true);
          expect(restored.drawImage).toHaveBeenCalledOnce();
          expect(scene.stats()).toMatchObject({ foregroundFallbacks: 1 });
        } finally {
          fresh.index.dispose();
        }
      } finally {
        scene.dispose();
        index.dispose();
      }
    },
  );
  it('preserves stack order, sets DPR only when necessary and reuses the same meshes across navigation', async () => {
    const { scene, port, create, frame, index } = await fixture(renderer);
    try {
      expect(create).toHaveBeenCalledExactlyOnceWith(
        scene.canvas,
        expect.any(Function),
        expect.any(Function),
        renderer === 'webgl2' ? 'webgl' : 'webgpu',
        'dataset',
      );
      scene.render(frame);
      const order = port.drawMesh.mock.calls.map(([mesh]) => mesh.kind);
      expect(order).toEqual(['fill', 'path', 'path']);
      const resident = port.drawMesh.mock.calls.map(([mesh]) => mesh);
      const initial = scene.stats();
      expect(initial).toMatchObject({ builds: 2, hits: 0, chunks: 2, frames: 1 });
      for (let offset = 0; offset < 30; offset++) {
        scene.render({ ...frame, interacting: true, box: [offset / 100, 0, 2 + offset / 100, 1] });
        expect(port.drawMesh.mock.calls.slice(-3).map(([mesh]) => mesh)).toEqual(resident);
      }
      expect(port.resize).toHaveBeenCalledExactlyOnceWith(200, 100, 2);
      expect(port.createMesh).toHaveBeenCalledTimes(3);
      expect(scene.stats()).toMatchObject({ builds: 2, hits: 60, frames: 31 });
      scene.render({ ...frame, pixelRatio: 1.25 });
      scene.render({ ...frame, width: 400, height: 200, pixelRatio: 1.25 });
      expect(port.resize.mock.calls).toEqual([
        [200, 100, 2],
        [200, 100, 1.25],
        [400, 200, 1.25],
      ]);
      expect(port.createMesh).toHaveBeenCalledTimes(3);
      expect(port.begin).toHaveBeenCalledTimes(33);
      expect(port.end).toHaveBeenCalledTimes(33);
      scene.render({ ...frame, layers: [] });
      expect(port.end.mock.invocationCallOrder.at(-1)!).toBeLessThan(
        port.destroy.mock.invocationCallOrder[0],
      );
      expect(scene.stats()).toMatchObject({ residentBytes: 0, chunks: 0 });
      expect(scene.queryPixel(50, 50)).toEqual([]);
    } finally {
      scene.dispose();
      index.dispose();
    }
    expect(port.dispose).toHaveBeenCalledOnce();
  });
  it.each(['early upload', 'late upload', 'early submission', 'late submission'] as const)(
    'ends an interrupted frame and recovers without stale identity after %s',
    async (failure) => {
      const { scene, port, frame, index, report } = await fixture(renderer);
      const error = new Error('draw failure');
      try {
        scene.render(frame);
        expect(scene.queryPixel(50, 50)).toHaveLength(1);
        const good = port.drawMesh.mock.calls.slice(0, 2).map(([mesh]) => mesh);
        const late = failure.startsWith('late');
        const stage = failure.endsWith('upload') ? port.createMesh : port.drawMesh;
        if (failure.endsWith('upload')) {
          index.update(index.dataset);
          if (late)
            port.createMesh.mockImplementationOnce((buffer) =>
              GpuRenderer.prototype.createMesh.call(port.gpu, buffer),
            );
        } else if (late) port.drawMesh.mockImplementationOnce(() => undefined);
        stage.mockImplementationOnce(() => {
          throw error;
        });
        const before = port.end.mock.calls.length;
        expect(() => scene.render(frame)).toThrow(error);
        expect(scene.queryPixel(50, 50)).toEqual([]);
        expect(port.end).toHaveBeenCalledTimes(before + 1);
        if (failure.endsWith('upload')) expect(port.gpu.stats.liveBufferBytes).toBe(0);
        expect(report).not.toHaveBeenCalled();
        port.drawMesh.mockClear();
        scene.render(frame);
        expect(port.drawMesh.mock.calls.map(([mesh]) => mesh.kind)).toEqual([
          'fill',
          'path',
          'path',
        ]);
        expect(scene.queryPixel(50, 50)).toHaveLength(1);
        if (failure.endsWith('submission'))
          expect(port.drawMesh.mock.calls.slice(0, 2).map(([mesh]) => mesh)).toEqual(good);
        expect(scene.stats()).toMatchObject({ frames: 2, chunks: 2 });
      } finally {
        scene.dispose();
        index.dispose();
      }
      expect(port.gpu.stats.liveBufferBytes).toBe(0);
    },
  );
  it('does not publish the last transform during a lost begin, and reuploads only after re-acquisition', async () => {
    const { scene, port, frame, create, index, invalidate } = await fixture(renderer);
    try {
      scene.render(frame);
      expect(scene.queryPixel(50, 50)).toHaveLength(1);
      port.device.isLost = true;
      expect(scene.queryPixel(50, 50)).toEqual([]);
      expect([...scene.searchVisible(box.box)]).toEqual([]);
      expect(scene.stats()).toMatchObject({ frames: 1, pending: 1 });
      expect(scene.render({ ...frame, box: [4, 0, 6, 1] })).toBe(false);
      port.device.isLost = false;
      expect(scene.queryPixel(50, 50)).toEqual([]);
      expect(port.end).toHaveBeenCalledOnce();
      expect(port.drawMesh).toHaveBeenCalledTimes(3);
      const invalidateDevice = create.mock.calls[0][1];
      invalidateDevice();
      expect(invalidate).toHaveBeenCalledOnce();
      expect(port.destroy).toHaveBeenCalledTimes(3);
      expect(port.gpu.stats.liveBufferBytes).toBe(0);
      expect(scene.render(frame)).toBe(true);
      expect(scene.stats()).toMatchObject({ frames: 2, pending: 0 });
      expect(port.createMesh).toHaveBeenCalledTimes(6);
      expect(scene.queryPixel(50, 50)).toHaveLength(1);
    } finally {
      scene.dispose();
      index.dispose();
    }
  });
  it('finishes and retires all temporary draws when submission fails, then retries without the stale filter', async () => {
    const { port, frame, index, area } = await fixture(renderer);
    const painter = await LumaDatasetPainter.create(
      document.createElement('canvas'),
      renderer,
      vi.fn(),
      vi.fn(),
    );
    try {
      expect(painter.begin(frame)).toBe(true);
      painter.draw(index, area, frame, { rows: [1] });
      expect(port.destroy).not.toHaveBeenCalled();
      port.end.mockImplementationOnce(() => {
        throw new Error('submit rejected');
      });
      expect(() => painter.end()).toThrow('submit rejected');
      expect(port.destroy).toHaveBeenCalledTimes(2);
      expect(port.stats.liveBufferBytes).toBe(0);
      painter.end();
      expect(port.end).toHaveBeenCalledOnce();
      expect(painter.begin(frame)).toBe(true);
      painter.draw(index, area, frame, {});
      painter.end();
      expect(port.inputs.at(-2)?.count).toBe(12);
    } finally {
      painter.dispose();
      index.dispose();
    }
    expect(port.stats.liveBufferBytes).toBe(0);
  });
  it('keeps a complete cache on another device when the first device resets a shared index', async () => {
    const first = await fixture(renderer);
    const second = deviceProbe();
    first.create.mockResolvedValueOnce(second.gpu);
    const duplicate = new Scene(
      document.createElement('div'),
      renderer,
      vi.fn(),
      vi.fn(),
      LumaDatasetPainter.create,
    );
    await duplicate.initialize();
    try {
      first.scene.render(first.frame);
      duplicate.render(first.frame);
      const resident = second.drawMesh.mock.calls.map(([mesh]) => mesh);
      first.create.mock.calls[0][1]();
      expect(first.port.stats.liveBufferBytes).toBe(0);
      expect(second.destroy).not.toHaveBeenCalled();
      first.scene.dispose();
      duplicate.render(first.frame);
      expect(second.drawMesh.mock.calls.slice(-3).map(([mesh]) => mesh)).toEqual(resident);
      expect(second.createMesh).toHaveBeenCalledTimes(3);
      expect(duplicate.queryPixel(50, 50)).toHaveLength(1);
    } finally {
      first.scene.dispose();
      duplicate.dispose();
      first.index.dispose();
    }
    expect(second.dispose).toHaveBeenCalledOnce();
    expect(second.destroy).toHaveBeenCalledTimes(3);
  });
  it('removes the backing canvas and all owners when an active submission and color cleanup independently fail', async () => {
    const { port, frame, index, area, container, scene } = await fixture(renderer);
    const canvas = scene.canvas;
    const painter = await LumaDatasetPainter.create(canvas, renderer, vi.fn(), vi.fn());
    const end = new Error('end failed'),
      colors = new Error('color parser failed');
    const release = vi.spyOn(GpuColors.prototype, 'dispose').mockImplementationOnce(() => {
      throw colors;
    });
    painter.begin(frame);
    painter.draw(index, area, frame);
    port.end.mockImplementationOnce(() => {
      throw end;
    });
    expect(() => painter.dispose()).toThrow(expect.objectContaining({ errors: [end, colors] }));
    expect(port.stats.liveBufferBytes).toBe(0);
    expect(port.dispose).toHaveBeenCalledOnce();
    expect(port.destroy).toHaveBeenCalledTimes(2);
    painter.dispose();
    expect(painter.begin(frame)).toBe(false);
    expect(release).toHaveBeenCalledOnce();
    scene.dispose();
    index.dispose();
    expect(container.childElementCount).toBe(0);
    expect(canvas.width).toBe(0);
  });
});

async function livePainter(rows = 2, budget?: number) {
  vi.spyOn(performance, 'now').mockReturnValue(0);
  const out = frameProbe(),
    sample = parcels(rows),
    probe = deviceProbe();
  const create = vi.spyOn(GpuRenderer, 'create').mockResolvedValue(probe.gpu);
  const painter = await LumaDatasetPainter.create(
    document.createElement('canvas'),
    'webgpu',
    vi.fn(),
    vi.fn(),
    budget,
  );
  const draw = (style: DatasetStyle = {}, view: DatasetView = box) => {
    const start = probe.drawMesh.mock.calls.length;
    if (!painter.begin(view)) throw new Error('Device rejected test submission');
    try {
      painter.draw(sample.index, sample.area, view, style);
    } finally {
      painter.end();
    }
    return probe.drawMesh.mock.calls.slice(start);
  };
  return { ...sample, ...probe, out, create, painter, draw };
}

describe('visibility and polygon ownership', () => {
  it('uses the offscreen CPU job on a pan and uploads only after the chunk becomes visible', async () => {
    const { index, painter, draw, createMesh } = await livePainter(2048);
    try {
      draw({}, { ...box, box: [500, 0, 975, 1] });
      await vi.waitFor(() => expect(painter.stats().preparedBytes).toBeGreaterThan(0));
      expect(createMesh).toHaveBeenCalledTimes(2);
      draw({}, { ...box, box: [900, 0, 1300, 1] });
      expect(painter.stats()).toMatchObject({ preparedHits: 1, hits: 1, chunks: 2 });
      expect(createMesh).toHaveBeenCalledTimes(4);
    } finally {
      painter.dispose();
      index.dispose();
    }
  });
  it('keeps fills and outlines in per-feature order with one draw per mixed-color chunk', async () => {
    const { index, painter, draw, inputs, createMesh } = await livePainter(1025);
    const palette = vi
      .spyOn(GpuColors.prototype, 'resolve')
      .mockImplementation((color) => (color === 'red' ? [1, 0, 0, 1] : [0, 0, 1, 1]));
    try {
      const style = { fill: 'blue', stroke: 'red', opacity: 0.5 };
      const wide = { ...box, box: [0, 0, 1025, 1] as const };
      const whole = draw(style, wide);
      expect(whole).toHaveLength(2);
      expect(whole.map(([mesh]) => mesh.polygon.triangles)).toEqual([2048, 2]);
      expect(inputs[0].vertices.byteLength).toBe(1024 * 8 * 7 * 4);
      expect(whole[0][1]).toMatchObject({ polygonFill: [0, 0, 1, 0.5], color: [1, 0, 0, 0.5] });
      const commands = (mesh: (typeof inputs)[number]) => {
        const order: string[] = [];
        for (let i = 0; i < mesh.count; i++) {
          const at = 7 * (i + 1),
            flag = mesh.vertices[at + 6];
          if (flag === 4) continue;
          if (flag === 9) {
            const id = Math.min(
              mesh.vertices[at - 7],
              mesh.vertices[at],
              mesh.vertices[at + 7],
              mesh.vertices[at + 14],
            );
            order.push('F' + id, 'F' + id);
          } else if (flag === 8)
            order.push(
              'F' + Math.min(mesh.vertices[at - 7], mesh.vertices[at], mesh.vertices[at + 7]),
            );
          else order.push('S');
        }
        return order;
      };
      expect(commands(inputs[0])).toEqual(
        Array.from({ length: 1024 }, (_, i) => ['F' + i, 'F' + i, 'S', 'S', 'S', 'S']).flat(),
      );
      expect(commands(inputs[1])).toEqual(['F1024', 'F1024', 'S', 'S', 'S', 'S']);
      const clipped = draw(style, { ...box, box: [2.25, 0, 2.75, 1] });
      expect(clipped).toHaveLength(1);
      expect(clipped[0][0]).toBe(whole[0][0]);
      expect(createMesh).toHaveBeenCalledTimes(2);
      expect(draw({ ...style, stroke: 'blue' })).toHaveLength(2);
      const selected = draw({ ...style, rows: [0, 3, 3] }, wide);
      expect(selected).toHaveLength(1);
      expect(commands(inputs.at(-1)!)).toEqual(
        [0, 3, 3].flatMap((i) => ['F' + i, 'F' + i, 'S', 'S', 'S', 'S']),
      );
    } finally {
      palette.mockRestore();
      painter.dispose();
      index.dispose();
    }
  });
  it.each([1, 2, 3, 5, 9, 17, 33])(
    'prepares %i neighboring partitions exactly once across alternating pans and a distant jump',
    async (count) => {
      const { area, index, painter, draw, createMesh, destroy } = await livePainter(count * 1024);
      try {
        const layout = index.partition(area);
        const zoom = (i: number) => ({
          ...box,
          box: [i * 1024 + 10, 0, i * 1024 + 20, 1] as const,
        });
        const basis = draw({}, zoom(0));
        expect(basis.map(([mesh]) => mesh.kind)).toEqual(['fill', 'path']);
        for (let k = 0; k < count; k++) {
          const packet = draw({}, zoom(k));
          expect(packet).toHaveLength(2);
          expect(packet[0][0].count).toBe(1024 * 6);
          expect(packet[1][0].count).toBe(1024 * 7 - 3);
          expect(createMesh).toHaveBeenCalledTimes((k + 1) * 2);
          expect(draw({}, zoom(0))).toEqual(basis);
          expect(destroy).not.toHaveBeenCalled();
        }
        expect(layout.offsets).toHaveLength(count + 1);
        expect(painter.stats()).toMatchObject({
          builds: count,
          hits: count + 1,
          chunks: count,
          evictions: 0,
        });
        const hidden = draw({}, { ...box, box: [-100, -100, -50, -50] });
        expect(hidden).toEqual([]);
        expect(createMesh).toHaveBeenCalledTimes(count * 2);
        expect(destroy).toHaveBeenCalledTimes(count * 2);
        expect(painter.stats().residentBytes).toBe(0);
        const again = draw({}, zoom(0));
        expect(again.map(([mesh]) => mesh.kind)).toEqual(basis.map(([mesh]) => mesh.kind));
        expect(again[0][0]).not.toBe(basis[0][0]);
        expect(createMesh).toHaveBeenCalledTimes(count * 2 + 2);
      } finally {
        painter.dispose();
        index.dispose();
      }
      expect(destroy).toHaveBeenCalledTimes(count * 2 + 2);
    },
  );
  it.each([0, 0.05, 0.25, 0.5, 0.75, 1])(
    'preserves source-order alpha %s and recomputes paint from current draw arguments',
    async (opacity) => {
      const { draw, index, painter, createMesh } = await livePainter();
      try {
        const style = { opacity, strokeOpacity: 0.25, strokeWidth: 3, dash: [4, 3] };
        const original = draw(style);
        expect(original.map(([mesh]) => mesh.kind)).toEqual(['fill', 'path']);
        expect(original[0][1].color[3]).toBe(opacity);
        expect(original[1][1]).toMatchObject({
          width: 3,
          dash: [4, 3],
          color: [32 / 255, 64 / 255, 96 / 255, 0.25],
        });
        style.opacity = 1 - opacity;
        style.dash[1] = 10;
        const replacement = draw(style);
        expect(replacement[0][0]).toBe(original[0][0]);
        expect(replacement[1][0]).toBe(original[1][0]);
        expect(replacement[0][1].color[3]).toBe(1 - opacity);
        expect(replacement[1][1].dash).toEqual([4, 10]);
        expect(createMesh).toHaveBeenCalledTimes(2);
        expect(draw({ opacity: 0 })).toEqual([]);
        expect(painter.stats()).toMatchObject({ residentBytes: 0, chunks: 0 });
      } finally {
        painter.dispose();
        index.dispose();
      }
    },
  );
  it.each([[0], [1], [0, 1], [1, 0], [0, 1, 0], []].map((selection) => ({ selection })))(
    'honors feature selector %j in its own draw slot and keeps fill and reversed outline aligned',
    async ({ selection }) => {
      const { draw, index, painter, inputs, stats } = await livePainter();
      try {
        const draws = draw({ rows: selection });
        if (!selection.length) {
          expect(draws).toEqual([]);
          expect(inputs).toEqual([]);
          return;
        }
        expect(draws.map(([mesh]) => mesh.kind)).toEqual(['fill', 'path']);
        const [fill, border] = inputs;
        expect(fill.count).toBe(selection.length * 6);
        expect(border.memberRanges).toHaveLength(selection.length * 3);
        for (const [slot, id] of selection.entries()) {
          const group = [...fill.indices!.subarray(slot * 6, slot * 6 + 6)];
          const xx = group.map((at) => fill.vertices[at * 4] + fill.vertices[at * 4 + 2]);
          expect([Math.min(...xx), Math.max(...xx)]).toEqual([id, id + 1]);
        }
        expect(stats.liveBufferBytes).toBe(0);
        expect(painter.stats().residentBytes).toBe(0);
      } finally {
        painter.dispose();
        index.dispose();
      }
    },
  );
  it.each([17, 100, 1000, 1001, 1501, 3000, 8193])(
    'presents all %i translucent adjacent parcels once, with no invisible join or unbounded expansion',
    async (n) => {
      const { draw, index, painter, inputs, stats } = await livePainter(n);
      try {
        const render = () => draw({ opacity: 0.3 }, { ...box, box: [0, 0, n, 1] });
        let packets = render();
        while (!packets.length) {
          await vi.waitFor(() => expect(painter.stats().preparedBytes).toBeGreaterThan(0));
          packets = render();
        }
        const fills = inputs.filter((packet) => packet.kind === 'fill');
        const edges = inputs.filter((packet) => packet.kind === 'path');
        expect(packets).toHaveLength(2 * Math.ceil(n / 1024));
        expect(packets.every(([mesh], i) => mesh.kind === (i % 2 ? 'path' : 'fill'))).toBe(true);
        expect(fills.reduce((sum, g) => sum + g.count, 0)).toBe(n * 6);
        expect(Math.max(...fills.map((g) => g.vertices.length))).toBeLessThanOrEqual(5 * 4 * 1024);
        expect(edges.reduce((sum, g) => sum + (g.memberRanges?.length ?? 0) / 3, 0)).toBe(n);
        expect(stats.liveBufferBytes).toBeGreaterThan(0);
        const coordinates = new Set<number>();
        for (const g of fills) {
          for (let i = 0; i < g.indices!.length; i += 6) {
            const ids = Array.from(g.indices!.subarray(i, i + 6));
            const bounds = ids.map((k) => g.vertices[k * 4] + g.vertices[k * 4 + 2]);
            const left = Math.min(...bounds);
            expect(Math.max(...bounds) - left).toBe(1);
            expect(coordinates.has(left)).toBe(false);
            coordinates.add(left);
          }
        }
        expect(coordinates.size).toBe(n);
        const reused = draw({ opacity: 0.3 }, { ...box, box: [0, 0, n, 1] });
        for (const [i, [mesh]] of reused.entries()) expect(mesh).toBe(packets[i][0]);
      } finally {
        painter.dispose();
        index.dispose();
      }
    },
  );
  it.each([1, 3, 20, 128])(
    'coalesces %i edits of one reversed boundary and atomically refreshes both owners without touching an unrelated partition',
    async (edits) => {
      const { draw, index, painter, arcs, dataset, update, destroy } = await livePainter(2300);
      try {
        const screen = { ...box, box: [0, 0, 2300, 1] as const };
        let baseline = draw({ opacity: 0.5 }, screen);
        while (!baseline.length) {
          await vi.waitFor(() => expect(painter.stats().preparedBytes).toBeGreaterThan(0));
          baseline = draw({ opacity: 0.5 }, screen);
        }
        const beforeHits = painter.stats().hits;
        const first = arcs.ii[1024];
        for (let n = 0; n < edits; n++) {
          arcs.xx[first] += 0.00001;
          refreshArcBounds(arcs, 1024);
          index.update(dataset, { arcs: [1024] });
        }
        const current = draw({ opacity: 0.5 }, screen);
        expect(current).toHaveLength(6);
        expect(current[4][0]).toBe(baseline[4][0]);
        expect(current[5][0]).toBe(baseline[5][0]);
        expect(update).toHaveBeenCalledTimes(4);
        expect(
          update.mock.calls.filter(([, old, next]) => old.kind === 'fill' && next.kind === 'fill'),
        ).toHaveLength(2);
        expect(
          update.mock.calls
            .flatMap(([, old, next]) =>
              Array.from(next.vertices).some((v, i) => v !== old.vertices[i]) ? [next.kind] : [],
            )
            .sort(),
        ).toEqual(['fill', 'path']);
        expect(destroy).not.toHaveBeenCalled();
        expect(painter.stats()).toMatchObject({
          hits: beforeHits + 1,
          builds: 5,
          chunks: 3,
          rangeWrites: 2,
        });
      } finally {
        painter.dispose();
        index.dispose();
      }
    },
  );
});

it.each(['webgl2', 'webgpu'] as const)(
  'deduplicates %s recovery and detaches all listeners, timing probes and canvas storage from the retired device',
  async (renderer) => {
    const { scene, frame, port, create, container, index, invalidate } = await fixture(renderer);
    const old = scene.canvas,
      next = deviceProbe();
    const wait = Promise.withResolvers<GpuRenderer>();
    try {
      scene.render(frame);
      scene.enableTiming(true);
      create.mockReturnValueOnce(wait.promise);
      const a = scene.recoverDevice(),
        b = scene.recoverDevice();
      expect(a).toBe(b);
      expect(scene.stats().pending).toBe(1);
      expect(create).toHaveBeenCalledTimes(2);
      expect(scene.canvas).toBe(old);
      expect(old.isConnected).toBe(true);
      expect(port.dispose).not.toHaveBeenCalled();
      wait.resolve(next.gpu);
      await Promise.all([a, b]);
      expect(scene.stats().pending).toBe(0);
      expect(next.enableTiming).toHaveBeenCalledExactlyOnceWith(true);
      expect(port.dispose).toHaveBeenCalledOnce();
      expect(port.destroy).toHaveBeenCalledTimes(3);
      expect([old.width, old.height]).toEqual([0, 0]);
      expect(scene.canvas).not.toBe(old);
      expect(scene.canvas.isConnected).toBe(true);
      expect(container.querySelectorAll('canvas')).toHaveLength(1);
      expect(invalidate).toHaveBeenCalledOnce();
      create.mock.calls[0][1]();
      expect(invalidate).toHaveBeenCalledOnce();
      scene.render(frame);
      expect(next.drawMesh).toHaveBeenCalledTimes(3);
      expect(scene.stats()).toMatchObject({ recoveries: 1, hits: 0, builds: 2 });
    } finally {
      scene.dispose();
      index.dispose();
    }
    expect(next.dispose).toHaveBeenCalledOnce();
  },
);
it.each(['late open', 'late recovery', 'failed retry'])(
  'suppresses stale ownership after %s and never revives a disposed scene',
  async (mode) => {
    const out = frameProbe();
    const pending = Promise.withResolvers<GpuRenderer>();
    const first = deviceProbe(),
      replacement = deviceProbe();
    const create = vi.spyOn(GpuRenderer, 'create');
    if (mode === 'late open') create.mockReturnValueOnce(pending.promise);
    else create.mockResolvedValueOnce(first.gpu).mockReturnValueOnce(pending.promise);
    const invalidate = vi.fn(),
      report = vi.fn();
    const scene = new Scene(out.container, 'webgpu', invalidate, report, LumaDatasetPainter.create);
    const opened = scene.initialize();
    expect(scene.initialize()).toBe(opened);
    if (mode !== 'late open') await opened;
    const task = mode === 'late open' ? opened : scene.recoverDevice();
    if (mode === 'failed retry') {
      pending.reject(new Error('lost adapter'));
      await expect(task).rejects.toThrow('lost adapter');
      expect(scene.stats().pending).toBe(0);
      expect(first.dispose).not.toHaveBeenCalled();
      create.mockResolvedValueOnce(replacement.gpu);
      await scene.recoverDevice();
      expect(first.dispose).toHaveBeenCalledOnce();
      expect(scene.stats().recoveries).toBe(1);
      scene.dispose();
    } else {
      scene.dispose();
      pending.resolve(replacement.gpu);
      await task;
    }
    expect(replacement.dispose).toHaveBeenCalledOnce();
    expect(out.container.childElementCount).toBe(0);
    const count = invalidate.mock.calls.length;
    for (const [_, lost] of create.mock.calls) lost();
    expect(invalidate).toHaveBeenCalledTimes(count);
    await expect(scene.recoverDevice()).rejects.toThrow('disposed');
  },
);

describe('multiple dynamic views over one source', () => {
  it.each([0.125, 0.5, 1, 2, 4, 8, 128, 1024])(
    'updates camera scale %s without stale pixels, upload churn or stale culling',
    async (factor) => {
      const { scene, frame, port, index } = await fixture();
      try {
        scene.render(frame);
        const original = port.drawMesh.mock.calls.map(([mesh]) => mesh);
        const box = [0, 0, 2 / factor, 1 / factor] as const;
        const closer = { ...frame, box };
        scene.render(closer);
        const matrix = port.begin.mock.calls.at(-1)![0];
        expect(matrix.project(0, 0)).toEqual([0, 100]);
        expect(matrix.project(2 / factor, 1 / factor)).toEqual([200, 0]);
        expect(port.resize).toHaveBeenCalledOnce();
        expect(port.createMesh).toHaveBeenCalledTimes(3);
        expect(port.drawMesh.mock.calls.slice(3).map(([mesh]) => mesh)).toEqual(original);
        for (const x of [40, 120]) {
          const id = Math.floor(x / (100 * factor));
          expect(
            scene
              .queryPixel(x, 50, 0)
              .filter((h) => h.layerId === 'area')
              .map((h) => h.row),
          ).toEqual(id < 2 ? [id] : []);
        }
        scene.render(frame);
        expect(port.drawMesh.mock.calls.slice(-3).map(([mesh]) => mesh)).toEqual(original);
      } finally {
        scene.dispose();
        index.dispose();
      }
    },
  );
  it.each([
    'label',
    'opacity',
    'zoom',
    'offscreen',
    'no layers',
    'screen generation',
    'dataset generation',
  ] as const)('replays the latest display generation exactly once after %s', async (change) => {
    const { scene, frame, port, index, dataset } = await fixture();
    try {
      scene.render(frame);
      const packets = port.drawMesh.mock.calls.map(([mesh]) => mesh);
      port.drawMesh.mockClear();
      const [base, top] = frame.layers;
      if (!('index' in base) || base.spec.type !== 'fill') throw new Error('Expected fill source');
      if (change === 'dataset generation') index.update(dataset);
      const next =
        change === 'no layers'
          ? { ...frame, layers: [] }
          : change === 'offscreen'
            ? { ...frame, box: [-10, -10, -1, -1] as const }
            : change === 'zoom'
              ? { ...frame, zoom: 3 }
              : {
                  ...frame,
                  layers: [
                    {
                      ...base,
                      geometryGeneration: change === 'screen generation' ? 2 : 0,
                      spec: {
                        ...base.spec,
                        label: change === 'label' ? { text: 'A', allowOverlap: true } : undefined,
                        paint: {
                          ...base.spec.paint,
                          'fill-opacity': change === 'opacity' ? 0.25 : 0.55,
                        },
                      },
                    },
                    top,
                  ],
                };
      scene.render(next);
      const missing = change === 'no layers' || change === 'offscreen';
      expect(port.drawMesh).toHaveBeenCalledTimes(missing ? 0 : 3);
      if (missing) {
        expect(scene.queryPixel(50, 50)).toEqual([]);
        expect(port.destroy).toHaveBeenCalledTimes(3);
      } else {
        const invalidate = change === 'dataset generation' || change === 'screen generation';
        const used = port.drawMesh.mock.calls.map(([mesh]) => mesh);
        expect(used.map((mesh, i) => mesh !== packets[i])).toEqual([
          invalidate,
          invalidate,
          change === 'dataset generation',
        ]);
        expect(port.drawMesh.mock.calls[0][1].color[3]).toBe(change === 'opacity' ? 0.25 : 0.55);
        expect(port.drawImage).toHaveBeenCalledTimes(change === 'label' ? 1 : 0);
        if (change === 'label') {
          const [labels] = port.drawImage.mock.calls[0];
          expect(labels.width).toBe(400);
          expect(port.drawImage.mock.invocationCallOrder[0]).toBeLessThan(
            port.drawMesh.mock.invocationCallOrder[2],
          );
          scene.render({ ...frame, layers: [top] });
          expect(labels.width).toBe(0);
          expect(labels.height).toBe(0);
        }
      }
    } finally {
      scene.dispose();
      index.dispose();
    }
  });
  it.each([0, 1, 2])(
    'keeps selected row order intact under an opacity change between submissions %i',
    async (first) => {
      const { scene, frame, port, index } = await fixture();
      try {
        const [fill, top] = frame.layers;
        if (!('index' in fill) || fill.spec.type !== 'fill')
          throw new Error('Expected drawable layer');
        const spec = fill.spec;
        const make = (id: string, n: number) => ({
          ...fill,
          spec: { ...spec, id, paint: { ...spec.paint, 'fill-opacity': (n + 1) / 5 } },
        });
        const displays = [make('a', 0), make('b', 1), make('c', 2)];
        const shifted = [...displays.slice(first), ...displays.slice(0, first)];
        scene.render({ ...frame, layers: [...shifted, top] });
        expect(port.drawMesh.mock.calls.map(([mesh]) => mesh.kind)).toEqual([
          'fill',
          'path',
          'fill',
          'path',
          'fill',
          'path',
          'path',
        ]);
        const alpha = port.drawMesh.mock.calls
          .filter(([mesh]) => mesh.kind === 'fill')
          .map(([, style]) => style.color[3]);
        expect(alpha).toEqual(shifted.map((entry) => entry.spec.paint['fill-opacity']));
        expect(port.createMesh).toHaveBeenCalledTimes(3);
        expect(scene.queryPixel(50, 50, 0).map((hit) => hit.layerId)).toEqual(
          [...shifted].reverse().map((l) => l.spec.id),
        );
      } finally {
        scene.dispose();
        index.dispose();
      }
    },
  );
});
