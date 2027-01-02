// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, vi, expect } from 'vitest';
import type { VectorDataset, DataLayer } from '../../../src/domain/data/dataset';
import { RasterLeasePool } from '../../../src/domain/raster/dataset';
import { createDataTable } from '../../../src/domain/data/table';
import { createArcCollection } from '../../../src/domain/data/arcs';
import { DatasetSpatialIndex } from '../../../src/engine/query/spatial/dataset-index';
import { DisplayGeometry } from '../../../src/engine/rendering/geometry/display-geometry';
import {
  Scene,
  type SceneFrame,
  type SceneGpuFactory,
} from '../../../src/engine/rendering/scene/scene';

function points() {
  const layer: DataLayer = {
    id: 'origin',
    sourceId: 'data',
    name: 'points',
    layout: 'XY',
    geometry_type: 'point',
    featureIds: ['a', 'b', 'c'],
    data: createDataTable([{ id: 0 }, { id: 1 }, { id: 2 }]),
    shapes: {
      featureOffsets: Uint32Array.of(0, 1, 2, 3),
      xx: Float64Array.of(4, 4, 10),
      yy: Float64Array.of(6, 6, 0),
    },
  };
  const dataset: VectorDataset = {
    id: 'native',
    kind: 'vector',
    name: 'map',
    layers: [layer],
    info: {},
  };
  const index = new DatasetSpatialIndex(dataset);
  const frame: SceneFrame = {
    box: [0, 0, 10, 10],
    height: 100,
    width: 100,
    pixelRatio: 2,
    layers: [
      {
        index,
        layer,
        spec: {
          id: 'dots',
          source: 'data',
          type: 'circle',
          paint: { 'circle-radius': 4, 'circle-color': '#aaaaaa' },
        },
      },
      {
        index,
        layer,
        spec: {
          id: 'emphasis',
          source: 'data',
          type: 'circle',
          filter: ['==', ['get', 'id'], 1],
          paint: { 'circle-radius': 7, 'circle-color': '#ec0101' },
        },
      },
    ],
  };
  return { index, layer, dataset, frame };
}

const ctx = {
  putImageData: vi.fn(),
  resetTransform: vi.fn(),
  arc: vi.fn(),
  moveTo: vi.fn(),
  lineTo: vi.fn(),
  closePath: vi.fn(),
  beginPath: vi.fn(),
  setTransform: vi.fn(),
  clearRect: vi.fn(),
  fill: vi.fn(),
  stroke: vi.fn(),
  setLineDash: vi.fn(),
  save: vi.fn(),
  restore: vi.fn(),
  translate: vi.fn(),
  rotate: vi.fn(),
  fillText: vi.fn(),
  measureText: () => ({ width: 24 }),
  drawImage: vi.fn(),
};
beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() =>
    Object.assign(Object.create(null), ctx),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
function createScene() {
  const host = document.createElement('div');
  const scene = new Scene(host, 'canvas2d', vi.fn(), (error) => {
    throw error;
  });
  return { host, scene };
}

describe('shared display snapshots', () => {
  it('reuses native imagery through a gesture and commits once at rest', async () => {
    const { scene } = createScene();
    const pool = new RasterLeasePool(
      {
        metadata: {
          crs: 'EPSG:4326',
          origin: [0, 2],
          resolution: [1, -1],
          bounds: [0, 0, 2, 2],
          filename: 'elev.tif',
          fileSize: 4,
          lastModified: 0,
          noData: null,
          alphaBand: null,
          bigTiff: false,
          levels: [
            {
              id: 0,
              width: 2,
              height: 2,
              tileWidth: 2,
              tileHeight: 2,
              samples: 1,
              bits: [8],
              formats: [1],
              photometric: 1,
              subfileType: 0,
            },
          ],
        },
        readWindow: vi.fn(),
        renderTile: vi.fn(async () => ({
          width: 256,
          height: 256,
          rgba: new Uint8ClampedArray(256 * 256 * 4),
        })),
        dispose: vi.fn(),
        toReference: () => ({
          kind: 'raster',
          storage: 'external-file',
          filename: 'elev.tif',
          fileSize: 4,
          lastModified: 0,
          crs: 'EPSG:4326',
          format: 'geotiff',
        }),
      },
      false,
    );
    vi.stubGlobal('ImageData', class {});
    const frame: SceneFrame = {
      box: [0, 0, 2, 2],
      width: 100,
      height: 100,
      crs: 'EPSG:4326',
      layers: [{ spec: { source: 'tile', type: 'raster', id: 'tile' }, pool }],
    };
    const moved: SceneFrame = { ...frame, box: [0.25, 0.25, 1.75, 1.75] };
    try {
      await scene.initialize();
      scene.render(frame);
      await vi.waitFor(() => expect(scene.rasterStats().pendingFrames).toBe(0));
      scene.render(frame);
      expect(scene.rasterStats()).toMatchObject({
        readRequests: 1,
        committedFrames: 1,
        presentedTiles: 1,
      });
      scene.render({ ...moved, interacting: true });
      expect(ctx.drawImage).toHaveBeenCalled();
      expect(scene.rasterStats()).toMatchObject({
        readRequests: 1,
        committedFrames: 1,
        presentedTiles: 1,
      });
      scene.render(moved);
      await vi.waitFor(() => expect(scene.rasterStats().pendingFrames).toBe(0));
      scene.render(moved);
      scene.render(moved);
      expect(scene.rasterStats()).toMatchObject({
        readRequests: 2,
        committedFrames: 2,
        presentedTiles: 2,
      });
    } finally {
      scene.dispose();
      await pool.close();
      vi.unstubAllGlobals();
    }
  });
  it('tests the rendered stroke at reduced detail while retaining full workspace geometry', async () => {
    const { scene } = createScene();
    const { frame, dataset } = points();
    const line: DataLayer = {
      id: 'path',
      name: 'path',
      sourceId: 'data',
      geometry_type: 'polyline',
      layout: 'XY',
      featureIds: ['a'],
      shapes: {
        featureOffsets: Uint32Array.of(0, 1),
        partOffsets: Uint32Array.of(0, 1),
        arcIds: Int32Array.of(-1),
      },
    };
    dataset.layers = [line];
    dataset.arcs = createArcCollection(
      Uint32Array.of(3),
      Float64Array.of(1, 5, 9),
      Float64Array.of(5, 6, 5),
    );
    const index = new DatasetSpatialIndex(dataset),
      geometry = new DisplayGeometry();
    geometry.setLod({ pixelTolerance: 15 });
    try {
      await scene.initialize();
      scene.render({
        ...frame,
        layers: [
          {
            index,
            layer: line,
            ...geometry.resolve(index, frame),
            spec: { id: 'road', type: 'line', source: 'data' },
          },
        ],
      });
      expect(ctx.lineTo).toHaveBeenCalledExactlyOnceWith(10, 50);
      expect(scene.queryPixel(50, 50, 0)).toHaveLength(1);
      expect(scene.queryPixel(50, 40, 0)).toHaveLength(0);
      expect(index.pick(line, 5, 6, 0)).toHaveLength(1);
      expect(index.pick(line, 5, 5, 0)).toHaveLength(0);
    } finally {
      scene.dispose();
      index.dispose();
    }
  });
  it('picks the visible outline of a transparent polygon until the outline is also hidden', async () => {
    const { scene } = createScene();
    const { frame } = points();
    const area: DataLayer = {
      id: 'block',
      name: 'block',
      sourceId: 'data',
      geometry_type: 'polygon',
      layout: 'XY',
      featureIds: [1],
      shapes: {
        featureOffsets: Uint32Array.of(0, 1),
        partOffsets: Uint32Array.of(0, 1),
        arcIds: Int32Array.of(0),
      },
    };
    const index = new DatasetSpatialIndex({
      id: 'parcel',
      name: 'parcel',
      kind: 'vector',
      layers: [area],
      info: {},
      arcs: createArcCollection(
        Uint32Array.of(5),
        Float64Array.of(1, 1, 9, 9, 1),
        Float64Array.of(1, 9, 9, 1, 1),
      ),
    });
    const draw = (opacity?: number) =>
      scene.render({
        ...frame,
        layers: [
          {
            index,
            layer: area,
            spec: {
              id: 'block',
              source: 'data',
              type: 'fill',
              paint: { 'fill-opacity': 0, 'line-color': '#112244', 'line-opacity': opacity },
            },
          },
        ],
      });
    try {
      await scene.initialize();
      draw();
      expect(scene.queryPixel(50, 50, 0)).toHaveLength(0);
      expect(scene.queryPixel(10, 50, 0)).toHaveLength(1);
      draw(0);
      expect(scene.queryPixel(10, 50, 0)).toHaveLength(0);
    } finally {
      scene.dispose();
      index.dispose();
    }
  });
  it('rejects hollow marker centers and fully transparent paint, including expression colors', async () => {
    const { scene } = createScene();
    const { frame, index, layer } = points();
    try {
      await scene.initialize();
      scene.render({
        ...frame,
        layers: [
          {
            index,
            layer,
            spec: {
              id: 'outline',
              type: 'circle',
              source: 'data',
              paint: { 'circle-radius': 13, 'circle-fill': false, 'circle-stroke-width': 2 },
            },
          },
          {
            index,
            layer,
            spec: {
              id: 'hidden',
              type: 'circle',
              source: 'data',
              paint: { 'circle-color': ['match', ['get', 'id'], 0, 'rgba(255,0,0,0)', '#1230'] },
            },
          },
        ],
      });
      expect(scene.queryPixel(40, 40, 0)).toHaveLength(0);
      expect(scene.queryPixel(53, 40, 0).map((hit) => hit.layerId)).toEqual(['outline', 'outline']);
    } finally {
      scene.dispose();
      index.dispose();
    }
  });
  it('never reuses an earlier view for picking after device loss and releases resources on text errors', async () => {
    const { frame, index } = points();
    const host = document.createElement('div');
    const dispose = vi.fn();
    const scene = new Scene(host, 'webgl2', vi.fn(), vi.fn(), async () => ({
      begin: vi.fn().mockReturnValueOnce(true).mockReturnValue(false),
      draw: vi.fn(),
      drawImage: vi.fn(),
      forgetImage: vi.fn(),
      end: vi.fn(),
      stats: () => ({}),
      enableTiming: vi.fn(),
      available: true,
      probeCompletion: () => ({ poll: () => 'unavailable' as const, dispose: vi.fn() }),
      dispose,
    }));
    try {
      await scene.initialize();
      scene.render(frame);
      expect(scene.queryPixel(40, 40, 0)).toHaveLength(3);
      scene.render({ ...frame, box: [15, 0, 25, 10] });
      expect(scene.queryPixel(40, 40, 0)).toHaveLength(0);
      scene.installText({
        pending: 0,
        begin: vi.fn(),
        lookup: () => undefined,
        end: vi.fn(),
        dispose() {
          throw Error('glyph release');
        },
      });
      expect(() => scene.dispose()).toThrow('glyph release');
      expect(dispose).toHaveBeenCalledOnce();
      expect(host.childNodes).toHaveLength(0);
    } finally {
      scene.dispose();
      index.dispose();
    }
  });
  it('substitutes loaded icons for fallback markers and tests the transformed sprite footprint', async () => {
    const { scene } = createScene();
    const { frame, index, layer } = points();
    class Loaded {
      src = '';
      crossOrigin = '';
      complete = true;
      width = 24;
      height = 24;
      naturalWidth = 24;
      naturalHeight = 24;
      removeAttribute() {}
    }
    vi.stubGlobal('Image', Loaded);
    try {
      await scene.initialize();
      scene.render({
        ...frame,
        layers: [
          {
            index,
            layer,
            spec: {
              type: 'circle',
              source: 'data',
              id: 'pins',
              icon: {
                url: '/pin.png',
                size: [24, 10],
                anchor: [0.5, 0.5],
                offset: [22, 0],
                rotation: 90,
              },
            },
          },
        ],
      });
      expect(ctx.arc).not.toHaveBeenCalled();
      expect(ctx.drawImage).toHaveBeenCalledTimes(3);
      expect(scene.queryPixel(40, 40, 0)).toHaveLength(0);
      expect(scene.queryPixel(62, 51, 0)).toHaveLength(2);
      expect(scene.queryPixel(71, 40, 0)).toHaveLength(0);
      scene.render({
        ...frame,
        layers: [
          {
            index,
            layer,
            spec: {
              type: 'circle',
              source: 'data',
              id: 'lod-pins',
              icon: { url: '/pin.png', size: 10 },
              pointLod: { cellSize: 8 },
            },
          },
        ],
      });
      expect(ctx.drawImage).toHaveBeenCalledTimes(5);
      expect(scene.queryPixel(40, 40, 0)).toHaveLength(1);
    } finally {
      scene.dispose();
      index.dispose();
      vi.unstubAllGlobals();
    }
  });
  it('places labels in a visible interior span and gives a clipped reversed line an upright pose', async () => {
    const { scene } = createScene();
    const { frame, dataset } = points();
    const area: DataLayer = {
      id: 'blocks',
      sourceId: 'data',
      name: 'blocks',
      geometry_type: 'polygon',
      layout: 'XY',
      featureIds: ['a'],
      shapes: {
        featureOffsets: Uint32Array.of(0, 2),
        partOffsets: Uint32Array.of(0, 1, 2),
        arcIds: Int32Array.of(0, -2),
      },
    };
    const line: DataLayer = {
      ...area,
      id: 'road',
      geometry_type: 'polyline',
      shapes: {
        featureOffsets: Uint32Array.of(0, 1),
        partOffsets: Uint32Array.of(0, 1),
        arcIds: Int32Array.of(-3),
      },
    };
    dataset.layers = [area, line];
    dataset.arcs = createArcCollection(
      Uint32Array.of(5, 5, 2),
      Float64Array.of(0, 10, 10, 0, 0, 4, 6, 6, 4, 4, -10, 20),
      Float64Array.of(0, 0, 10, 10, 0, 4, 4, 6, 6, 4, 1, 1),
    );
    const index = new DatasetSpatialIndex(dataset);
    await scene.initialize();
    try {
      scene.render({
        ...frame,
        layers: [
          {
            index,
            layer: area,
            spec: {
              type: 'fill',
              source: 'data',
              id: 'blocks',
              label: { text: 'area', allowOverlap: true },
            },
          },
          {
            index,
            layer: line,
            spec: {
              type: 'line',
              source: 'data',
              id: 'road',
              label: { text: 'road', allowOverlap: true },
            },
          },
        ],
      });
      const [px, py] = ctx.translate.mock.calls[0];
      expect(px).toBeGreaterThan(0);
      expect(py).toBeGreaterThan(0);
      expect(px < 40 || px > 60 || py < 40 || py > 60).toBe(true);
      expect(ctx.translate.mock.calls[1]).toEqual([50, 90]);
      expect(Math.abs(ctx.rotate.mock.calls[1][0])).toBeLessThan(0.01);
    } finally {
      scene.dispose();
      index.dispose();
    }
  });
  it('releases optional text rendering on detach and respects the submitted label priority', async () => {
    const { scene } = createScene();
    const { frame, index, layer } = points();
    const draw = vi.fn(),
      dispose = vi.fn(),
      begin = vi.fn(),
      end = vi.fn();
    await scene.initialize();
    const detach = scene.installText({
      pending: 0,
      begin,
      end,
      dispose,
      lookup(text) {
        return { width: 10, height: 10, draw: () => draw(text) };
      },
    });
    try {
      scene.render({
        ...frame,
        layers: [
          {
            index,
            layer,
            spec: {
              id: 'symbols',
              source: 'data',
              type: 'circle',
              label: { field: 'id', priority: ['get', 'id'], maxLabels: 1 },
            },
          },
        ],
      });
      expect(draw.mock.calls).toEqual([['2']]);
      expect(begin).toHaveBeenCalledOnce();
      expect(end).toHaveBeenCalledOnce();
      detach();
      detach();
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      scene.dispose();
      index.dispose();
    }
    expect(dispose).toHaveBeenCalledOnce();
  });
  it('picks only submitted point representatives, in CSS pixels and in the current generation', async () => {
    const { index, layer, dataset, frame } = points();
    const { scene } = createScene();
    await scene.initialize();
    try {
      scene.render({
        ...frame,
        width: 200,
        layers: [
          {
            index,
            layer,
            spec: {
              id: 'sample',
              type: 'circle',
              source: 'data',
              pointLod: { cellSize: 10 },
              paint: { 'circle-radius': 4 },
            },
          },
        ],
      });
      expect(scene.queryPixel(80, 40, 0).map((hit) => hit.row)).toEqual([0]);
      expect(scene.queryPixel(85, 40, 0)).toEqual([]);
      expect(scene.queryPixel(83, 40, 0)[0].distance).toBeCloseTo(3);
      index.update(dataset);
      expect(scene.queryPixel(80, 40)).toEqual([]);
    } finally {
      scene.dispose();
      index.dispose();
    }
  });
  it('resolves filters and reverse drawing order from the presented frame and isolates map release', async () => {
    const { index, frame } = points();
    const first = createScene(),
      second = createScene();
    await Promise.all([first.scene.initialize(), second.scene.initialize()]);
    first.scene.render(frame);
    expect(first.scene.canvas.width).toBe(200);
    expect(ctx.arc).toHaveBeenCalledTimes(4);
    expect(ctx.arc).toHaveBeenCalledWith(40, 40, 7, 0, 2 * Math.PI);
    expect(first.scene.queryPixel(40, 40, 0).map((hit) => [hit.layerId, hit.row])).toEqual([
      ['emphasis', 1],
      ['dots', 1],
      ['dots', 0],
    ]);
    second.scene.render({ ...frame, layers: [frame.layers[0]] });
    first.scene.dispose();
    first.scene.dispose();
    expect(first.host.childNodes).toHaveLength(0);
    expect(first.scene.queryPixel(40, 40)).toEqual([]);
    expect(second.scene.queryPixel(40, 40, 0)).toHaveLength(2);
    second.scene.dispose();
    index.dispose();
  });
  it('places and hides attached symbols without hiding the geometry', async () => {
    const { index, layer, frame } = points();
    const { scene } = createScene();
    await scene.initialize();
    const render = (visibility: 'visible' | 'none') =>
      scene.render({
        ...frame,
        layers: [
          {
            index,
            layer,
            spec: {
              type: 'circle',
              source: 'data',
              id: 'places',
              symbol: { layout: { visibility, 'text-field': ['get', 'id'] } },
            },
          },
        ],
      });
    render('visible');
    expect(ctx.fillText).toHaveBeenCalled();
    ctx.fillText.mockClear();
    render('none');
    expect(ctx.fillText).not.toHaveBeenCalled();
    expect(scene.queryPixel(40, 40)).toHaveLength(2);
    scene.dispose();
    index.dispose();
  });
  it('supports explicit GPU retries without publishing a failed or duplicate device', async () => {
    const host = document.createElement('div');
    const requests = vi.fn(),
      invalidate = vi.fn(),
      retire = vi.fn(),
      destroy = vi.fn(),
      enableTiming = vi.fn();
    const factory: SceneGpuFactory = async () => {
      requests();
      const i = requests.mock.calls.length;
      if (i === 2) throw new Error('No adapter');
      return {
        begin: () => true,
        draw: vi.fn(),
        drawImage: vi.fn(),
        forgetImage: vi.fn(),
        end: vi.fn(),
        stats: () => ({ serial: i }),
        enableTiming,
        available: true,
        probeCompletion: () => ({ poll: () => 'unavailable', dispose: vi.fn() }),
        dispose: i === 1 ? retire : destroy,
      };
    };
    const scene = new Scene(host, 'webgl2', invalidate, vi.fn(), factory);
    await scene.initialize();
    const original = scene.canvas;
    scene.enableTiming(true);
    await expect(scene.recoverDevice()).rejects.toThrow('No adapter');
    expect(scene.canvas).toBe(original);
    expect(retire).not.toHaveBeenCalled();
    await Promise.all([scene.recoverDevice(), scene.recoverDevice()]);
    expect(requests).toHaveBeenCalledTimes(3);
    expect(retire).toHaveBeenCalledOnce();
    expect(enableTiming).toHaveBeenCalledTimes(2);
    expect(scene.stats()).toMatchObject({ serial: 3, recoveries: 1 });
    expect(scene.canvas).not.toBe(original);
    expect(host.childNodes).toHaveLength(1);
    expect(invalidate).toHaveBeenCalledOnce();
    scene.dispose();
    expect(destroy).toHaveBeenCalledOnce();
    await expect(scene.recoverDevice()).rejects.toThrow();
  });
  it('prevents a decoder arriving after disposal from attaching a device', async () => {
    const dispose = vi.fn();
    const gpu: Awaited<ReturnType<SceneGpuFactory>> = {
      begin: () => true,
      draw: vi.fn(),
      drawImage: vi.fn(),
      forgetImage: vi.fn(),
      end: vi.fn(),
      dispose,
      stats: () => ({}),
      enableTiming: vi.fn(),
      available: true,
      probeCompletion: () => ({ poll: () => 'unavailable', dispose: vi.fn() }),
    };
    const host = document.createElement('div');
    const scene = new Scene(host, 'webgl2', vi.fn(), vi.fn(), async () => gpu);
    const ready = scene.initialize();
    scene.dispose();
    await ready;
    expect(dispose).toHaveBeenCalledOnce();
    expect(host.childNodes).toHaveLength(0);
  });
});
