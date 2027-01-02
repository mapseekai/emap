// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDataTable } from '../../../src/domain/data/table';
import { DatasetSpatialIndex } from '../../../src/engine/query/spatial/dataset-index';
import type { DataLayer } from '../../../src/domain/data/dataset';
import type { SceneGpuFactory } from '../../../src/engine/rendering/scene/backend';
import { RasterLeasePool } from '../../../src/domain/raster/dataset';
import type { RasterSource, RasterRenderResult } from '../../../src/domain/raster/types';
import { Scene, type SceneFrame } from '../../../src/engine/rendering/scene/scene';
import { drawRasterFrame, RasterMeasurements } from '../../../src/engine/rendering/raster/frame';

function tile(value: number, alpha = 255): RasterRenderResult {
  const rgba = new Uint8ClampedArray(256 * 256 * 4);
  rgba.set([value, 100, 201, alpha]);
  return { width: 256, height: 256, rgba };
}
const pools: RasterLeasePool[] = [];
const scenes: Scene[] = [];
function raster(renderTile: NonNullable<RasterSource['renderTile']>) {
  const pool = new RasterLeasePool(
    {
      metadata: {
        crs: 'EPSG:4326',
        bounds: [0, 0, 16, 16],
        origin: [0, 16],
        resolution: [1, -1],
        levels: [
          {
            id: 0,
            width: 16,
            height: 16,
            tileWidth: 16,
            tileHeight: 16,
            samples: 1,
            bits: [8],
            formats: [1],
            photometric: 1,
            subfileType: 0,
          },
        ],
        filename: 'bands.tif',
        fileSize: 96,
        lastModified: 1,
        noData: null,
        alphaBand: null,
        bigTiff: false,
      },
      renderTile,
      readWindow: vi.fn(),
      dispose: vi.fn(),
      toReference: () => ({
        kind: 'raster',
        storage: 'external-file',
        filename: 'bands.tif',
        fileSize: 96,
        lastModified: 1,
        crs: 'EPSG:4326',
        format: 'geotiff',
      }),
    },
    false,
  );
  pools.push(pool);
  return pool;
}
function frame(pool: RasterLeasePool, width = 512, height = 256): SceneFrame {
  return {
    width,
    height,
    box: [0, 0, 16, 16],
    crs: 'EPSG:4326',
    layers: [{ pool, spec: { id: 'band', source: 'source', type: 'raster' } }],
  };
}

const write = vi.fn<(image: ImageData, x: number, y: number) => void>();
const composite = vi.fn<(image: HTMLCanvasElement, ...args: number[]) => void>();
const context = Object.assign(Object.create(null), {
  putImageData: write,
  drawImage: composite,
  clearRect: vi.fn(),
  setTransform: vi.fn(),
  save: vi.fn(),
  restore: vi.fn(),
});
async function mounted() {
  const invalidate = vi.fn(),
    error = vi.fn(),
    layerError = vi.fn();
  const host = document.createElement('div');
  const scene = new Scene(host, 'canvas2d', invalidate, error);
  scenes.push(scene);
  scene.onRasterError(layerError);
  await scene.initialize();
  return { scene, host, invalidate, error, layerError };
}
beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => context);
  vi.stubGlobal(
    'ImageData',
    class {
      constructor(
        readonly data: Uint8ClampedArray,
        readonly width: number,
        readonly height: number,
      ) {}
    },
  );
});
afterEach(async () => {
  for (const scene of scenes.splice(0)) scene.dispose();
  await Promise.all(pools.splice(0).map((pool) => pool.close()));
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('allows a slow sibling and queued edge tile to finish after a failed tile, then reports the first error once', async () => {
  const slow = Promise.withResolvers<RasterRenderResult>();
  const first = new Error('first decode failed');
  const read = vi
    .fn()
    .mockRejectedValueOnce(first)
    .mockReturnValueOnce(slow.promise)
    .mockResolvedValueOnce(tile(8))
    .mockRejectedValueOnce(new Error('second decode failed'))
    .mockResolvedValueOnce(tile(13));
  const pool = raster(read),
    view = frame(pool, 1025);
  const { scene, error, layerError, invalidate } = await mounted();
  scene.render(view);
  await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
  expect(error).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(5);
  expect(pool.stats().leases).toBe(1);
  scene.render(view);
  expect(scene.rasterStats()).toMatchObject({
    presentedTiles: 2,
    pendingFrames: 1,
    committedFrames: 0,
  });
  expect(composite).toHaveBeenCalledOnce();
  slow.resolve(tile(10));
  await vi.waitFor(() => expect(scene.rasterStats().pendingFrames).toBe(0));
  expect(error).toHaveBeenCalledExactlyOnceWith(first);
  expect(layerError).toHaveBeenCalledExactlyOnceWith({ layerId: 'band', error: first });
  expect(invalidate).toHaveBeenCalledTimes(3);
  expect(
    write.mock.calls.map(([image, x]) => [x, image.data[0]]).sort((a, b) => a[0] - b[0]),
  ).toEqual([
    [256, 10],
    [512, 8],
    [1024, 13],
  ]);
  scene.render(view);
  expect(scene.rasterStats()).toMatchObject({
    presentedTiles: 3,
    pendingFrames: 0,
    committedFrames: 1,
    taskLifecycle: { loadTileFailed: 2 },
  });
  expect(pool.stats().leases).toBe(0);
});

it.each(['dispose', 'hide', 'replace'] as const)(
  'cancels uncooperative tile reads on %s without painting stale bytes',
  async (action) => {
    const late = Promise.withResolvers<RasterRenderResult>();
    const read = vi.fn().mockReturnValue(late.promise);
    const pool = raster(read),
      view = frame(pool, 1536);
    const { scene, error, invalidate } = await mounted();
    scene.render(view);
    expect(read).toHaveBeenCalledTimes(4);
    expect(pool.stats().leases).toBe(4);
    const captured = read.mock.calls.map(([, signal]) => signal as AbortSignal);
    if (action === 'dispose') scene.dispose();
    else if (action === 'hide') scene.render({ ...view, layers: [] });
    else
      scene.render(
        frame(
          raster(async () => tile(25)),
          128,
        ),
      );
    await vi.waitFor(() => expect(scene.rasterStats().pendingFrames).toBe(0));
    expect(captured.every((s) => s.aborted)).toBe(true);
    expect(pool.stats().leases).toBe(0);
    const count = invalidate.mock.calls.length;
    late.resolve(tile(77));
    await late.promise;
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(4);
    expect(invalidate).toHaveBeenCalledTimes(count);
    expect(write.mock.calls.map(([image]) => image.data[0])).toEqual(
      action === 'replace' ? [25] : [],
    );
    expect(error).not.toHaveBeenCalled();
  },
);

it.each([0, 31, 127, 255])(
  'retains alpha %i in the exact RGBA upload and leaves provider storage untouched under a stretch',
  async (alpha) => {
    const native = tile(19, alpha),
      read = vi.fn(async () => native);
    const pool = raster(read),
      view = frame(pool, 256);
    await drawRasterFrame(
      context,
      pool,
      view,
      { 'raster-brightness-min': 0.25, 'raster-brightness-max': 0.75 },
      new AbortController().signal,
    );
    expect(write).toHaveBeenCalledOnce();
    expect([...write.mock.calls[0][0].data.slice(0, 4)]).toEqual([73, 114, 164, alpha]);
    expect([...native.rgba.slice(0, 4)]).toEqual([19, 100, 201, alpha]);
    expect(pool.source.readWindow).not.toHaveBeenCalled();
  },
);
it('starts sibling layers together and composites in stack order even when the top source resolves first', async () => {
  const lower = Promise.withResolvers<RasterRenderResult>(),
    upper = Promise.withResolvers<RasterRenderResult>();
  const a = raster(() => lower.promise),
    b = raster(() => upper.promise);
  const view = frame(a, 256);
  const top = { pool: b, spec: { type: 'raster' as const, source: 'other', id: 'upper' } };
  const both = { ...view, layers: [...view.layers, top] };
  const { scene } = await mounted();
  scene.render(both);
  expect(a.stats().leases).toBe(1);
  expect(b.stats().leases).toBe(1);
  upper.resolve(tile(20));
  await vi.waitFor(() => expect(scene.rasterStats().pendingFrames).toBe(1));
  scene.render(both);
  const [upperCanvas] = composite.mock.calls[0];
  lower.resolve(tile(10));
  await vi.waitFor(() => expect(scene.rasterStats().pendingFrames).toBe(0));
  scene.render(both);
  const lowerCanvas = composite.mock.calls[1][0];
  expect(lowerCanvas).not.toBe(upperCanvas);
  expect(composite.mock.calls[2][0]).toBe(upperCanvas);
  scene.render({ ...view, layers: [top, ...view.layers] });
  expect(composite.mock.calls.slice(-2).map((c) => c[0])).toEqual([upperCanvas, lowerCanvas]);
  expect(scene.rasterStats()).toMatchObject({
    cachedTiles: 2,
    presentedTiles: 2,
    committedFrames: 1,
    readRequests: 2,
  });
  scene.render(view);
  expect(upperCanvas.width).toBe(0);
  expect(lowerCanvas.width).toBe(256);
  scene.render({ ...view, layers: [] });
  expect(lowerCanvas.width).toBe(0);
  expect(scene.rasterStats()).toMatchObject({ cachedTiles: 0, planning: { layers: [] } });
});
it('reprojects only the preceding source, retains completed coverage on read failure and isolates opacity from pixel requests', async () => {
  const failed = new Error('bad window');
  const read = vi.fn().mockResolvedValueOnce(tile(18)).mockRejectedValueOnce(failed);
  const pool = raster(read);
  const { scene, error } = await mounted();
  const view = frame(pool, 256);
  scene.render(view);
  await vi.waitFor(() => expect(scene.rasterStats().pendingFrames).toBe(0));
  scene.render(view);
  const original = composite.mock.calls[0][0];
  const restyled = {
    ...view,
    layers: [
      {
        pool,
        spec: { id: 'band', source: 'source', type: 'raster' as const, paint: { opacity: 0.55 } },
      },
    ],
  };
  scene.render(restyled);
  expect(context.globalAlpha).toBe(0.55);
  expect(composite.mock.calls.at(-1)?.[0]).toBe(original);
  expect(read).toHaveBeenCalledOnce();
  const moved = { ...restyled, box: [4, 4, 12, 12] as const };
  for (let i = 0; i < 8; i++) scene.render({ ...moved, interacting: true });
  expect(read).toHaveBeenCalledOnce();
  expect(composite).toHaveBeenCalledWith(original, -128, -128, 512, 512);
  scene.render(moved);
  await vi.waitFor(() => expect(error).toHaveBeenCalledExactlyOnceWith(failed));
  expect(original.width).toBe(0);
  const current = composite.mock.calls.at(-1)![0];
  scene.render(moved);
  expect(composite.mock.calls.at(-1)![0]).toBe(current);
  expect(write).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledTimes(2);
  scene.dispose();
  expect(current.width).toBe(0);
});
it('limits concurrency, counts cropped edge cells once, and isolates current plan snapshots from cumulative work', async () => {
  const reads = vi.fn(async () => tile(1));
  const pool = raster(reads),
    metrics = new RasterMeasurements();
  const first = frame(pool, 513, 257);
  const run = drawRasterFrame(
    context,
    pool,
    first,
    { 'raster-resampling': 'linear' },
    new AbortController().signal,
    first.crs,
    metrics,
    'terrain',
  );
  expect(pool.stats().leases).toBe(4);
  await expect(run).resolves.toBe(6);
  expect(write.mock.calls.map(([, x, y]) => [x, y])).toEqual([
    [0, 0],
    [256, 0],
    [512, 0],
    [0, 256],
    [256, 256],
    [512, 256],
  ]);
  const before = metrics.snapshot();
  expect(before.planning.layers).toEqual([
    { id: 'terrain', grid: [3, 2], tiles: 6, selectedLevel: 0 },
  ]);
  expect(before.plannedLevels).toEqual([{ level: 0, count: 6 }]);
  await drawRasterFrame(
    context,
    pool,
    frame(pool, 256),
    {},
    new AbortController().signal,
    first.crs,
    metrics,
    'terrain',
  );
  expect(metrics.snapshot()).toMatchObject({
    planning: { layers: [{ grid: [1, 1], tiles: 1 }] },
    performance: { plannedTiles: 7, planningPasses: 2 },
  });
  expect(before.planning.layers[0].grid).toEqual([3, 2]);
  expect(pool.stats().leases).toBe(0);
});

it.each(['background', 'foreground', 'hidden', 'removed'] as const)(
  'composes geometry and a raster with exact immutable upload state when imagery is %s',
  async (position) => {
    const mapHost = document.createElement('div'),
      error = vi.fn(),
      draw = vi.fn(),
      forget = vi.fn(),
      reads = vi.fn(async () => tile(128, 128));
    const device: SceneGpuFactory = async () => ({
      begin: () => true,
      end: vi.fn(),
      draw,
      drawImage: draw,
      forgetImage: forget,
      stats: () => ({}),
      enableTiming: vi.fn(),
      available: true,
      probeCompletion: () => ({ poll: () => 'complete', dispose: vi.fn() }),
      dispose: vi.fn(),
    });
    const scene = new Scene(mapHost, 'webgpu', vi.fn(), error, device);
    scenes.push(scene);
    await scene.initialize();
    const pool = raster(reads),
      view = frame(pool, 256);
    const points: DataLayer = {
      id: 'people',
      layout: 'XY',
      name: 'people',
      sourceId: 'houses',
      geometry_type: 'point',
      featureIds: ['a'],
      shapes: {
        xx: Float64Array.of(8),
        yy: Float64Array.of(8),
        featureOffsets: Uint32Array.of(0, 1),
      },
      data: createDataTable([{ city: 'sample' }]),
    };
    const index = new DatasetSpatialIndex({
      kind: 'vector',
      id: 'cities',
      name: 'cities',
      info: {},
      layers: [points],
    });
    const entries = [
      { index, layer: points, spec: { id: 'dots', source: 'houses', type: 'circle' as const } },
    ];
    const display = {
      spec: {
        id: 'elev',
        type: 'raster' as const,
        source: 'file',
        paint: { opacity: 0.7, 'raster-resampling': 'nearest' as const },
      },
      pool,
    };
    const prepare = { ...view, layers: [display, ...entries] };
    try {
      scene.render(prepare);
      await vi.waitFor(() => expect(scene.rasterStats().pendingFrames).toBe(0));
      draw.mockClear();
      scene.render(prepare);
      expect(draw).toHaveBeenCalledTimes(2);
      const [canvas] = draw.mock.calls[0];
      expect(draw.mock.calls[0]).toEqual([canvas, prepare, 0.7, false, true]);
      expect(draw.mock.calls[1][0]).toBe(index);
      draw.mockClear();
      const redraw = {
        ...view,
        layers:
          position === 'background'
            ? [display, ...entries]
            : position === 'foreground'
              ? [...entries, display]
              : position === 'hidden'
                ? [
                    {
                      ...display,
                      spec: { ...display.spec, layout: { visibility: 'none' as const } },
                    },
                    ...entries,
                  ]
                : entries,
      };
      scene.render(redraw);
      expect(reads).toHaveBeenCalledOnce();
      if (position === 'foreground' || position === 'background') {
        expect(draw.mock.calls.map(([entry]) => entry)).toEqual(
          position === 'foreground' ? [index, canvas] : [canvas, index],
        );
        expect(forget).not.toHaveBeenCalled();
        expect(scene.rasterStats()).toMatchObject({
          cachedTiles: 1,
          committedFrames: 1,
          presentedTiles: 1,
        });
      } else {
        expect(draw).toHaveBeenCalledExactlyOnceWith(
          index,
          points,
          expect.objectContaining({ box: view.box }),
          expect.objectContaining({ radius: 4 }),
        );
        expect(forget).toHaveBeenCalledExactlyOnceWith(canvas);
        expect(canvas.width).toBe(0);
        expect(scene.rasterStats().cachedTiles).toBe(0);
      }
      expect(error).not.toHaveBeenCalled();
    } finally {
      scene.dispose();
      index.dispose();
    }
  },
);

it.each([1, 2, 3])(
  'paints %i ready siblings in a single map invalidation interval before the last delayed read',
  async (released) => {
    const jobs = Array.from({ length: 4 }, () => Promise.withResolvers<RasterRenderResult>());
    let i = 0;
    const pool = raster(() => jobs[i++].promise);
    const view = frame(pool, 512, 512);
    const queued = new Map<number, FrameRequestCallback>();
    let next = 0,
      scheduled: number | undefined;
    const request = vi.fn(() => {
      if (scheduled !== undefined) return;
      scheduled = ++next;
      queued.set(scheduled, () => {
        scheduled = undefined;
        scene.render(view);
      });
    });
    const scene = new Scene(document.createElement('div'), 'canvas2d', request, vi.fn());
    scenes.push(scene);
    await scene.initialize();
    scene.render(view);
    expect(i).toBe(4);
    for (let job = 0; job < released; job++) jobs[job].resolve(tile(job));
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(released));
    expect(composite).not.toHaveBeenCalled();
    expect(queued.size).toBe(1);
    const present = () => {
      for (const [id, run] of [...queued]) {
        queued.delete(id);
        run(0);
      }
    };
    present();
    expect(scene.rasterStats()).toMatchObject({
      presentedTiles: released,
      pendingFrames: 1,
      committedFrames: 0,
    });
    expect(composite).toHaveBeenCalledOnce();
    for (let job = released; job < 4; job++) jobs[job].resolve(tile(job));
    await vi.waitFor(() => expect(scene.rasterStats().pendingFrames).toBe(0));
    expect(queued.size).toBe(1);
    present();
    present();
    expect(scene.rasterStats()).toMatchObject({
      presentedTiles: 4,
      committedFrames: 1,
      cachedTiles: 4,
      readRequests: 4,
    });
    expect(composite).toHaveBeenCalledTimes(2);
  },
);

it.each([1, 2, 4, 8, 16])(
  'retains exactly one owner and bounded CPU storage across %i interrupted projected previews',
  async (laps) => {
    const data = tile(25, 0),
      read = vi.fn(async () => data);
    const pool = raster(read);
    const { scene, error } = await mounted(),
      reference = frame(pool, 256);
    scene.render(reference);
    await vi.waitFor(() => expect(scene.rasterStats().pendingFrames).toBe(0));
    scene.render(reference);
    let old = composite.mock.calls.at(-1)![0];
    for (let i = 1; i <= laps; i++) {
      const fresh = {
        ...reference,
        box: [i * 0.01, i * 0.01, 16 + i * 0.01, 16 + i * 0.01] as const,
      };
      for (let j = 0; j < 5; j++) scene.render({ ...fresh, interacting: true });
      expect(read).toHaveBeenCalledTimes(i);
      const preview = composite.mock.calls.at(-1)![0];
      expect(preview.width).toBe(256);
      scene.render(fresh);
      expect(preview.width).toBe(0);
      expect(old.width).toBe(0);
      await vi.waitFor(() => expect(scene.rasterStats().pendingFrames).toBe(0));
      scene.render(fresh);
      old = composite.mock.calls.at(-1)![0];
      expect(old.width).toBe(256);
      expect(scene.rasterStats()).toMatchObject({
        cachedTiles: 1,
        presentedTiles: i + 1,
        committedFrames: i + 1,
      });
      expect(pool.stats()).toMatchObject({ leases: 0, bytes: 0 });
    }
    expect(read).toHaveBeenCalledTimes(1 + laps);
    expect(error).not.toHaveBeenCalled();
    expect([...write.mock.calls.at(-1)![0].data.slice(0, 4)]).toEqual([25, 100, 201, 0]);
    scene.dispose();
    expect(old.height).toBe(0);
  },
);
