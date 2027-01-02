// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createEditor } from '../../../src/runtime/presets/editor';
import { createViewer } from '../../../src/runtime/presets/viewer';
import { DatasetSpatialIndex } from '../../../src/engine/query/spatial/dataset-index';
import { vectorStyle, type SceneVector } from '../../../src/engine/rendering/scene/vector';
import { PointLodCache } from '../../../src/engine/rendering/scene/point-lod';
import { DatasetMeshes } from '../../../src/engine/rendering/luma/dataset-meshes';
import { deviceProbe } from './device-probe';
import { frameProbe } from './frame-probe';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('moves the submitted component when another coordinate in the same feature is suppressed', async () => {
  const ui = frameProbe(400, 300);
  const map = await createEditor({
    container: ui.container,
    renderer: 'canvas2d',
    autoResize: false,
    crs: 'EPSG:4326',
    extent: [-4, -3, 4, 3],
  });
  try {
    await map.addSource('sites', {
      type: 'vector',
      data: {
        type: 'MultiPoint',
        coordinates: [
          [1.25, 0],
          [1.27, 0],
        ],
      },
    });
    map.addLayer({ id: 'dots', source: 'sites', type: 'circle', pointLod: { cellSize: 50 } });
    ui.flush();
    const pixel = map.project(1.27, 0);
    expect(map.queryRenderedFeatures(pixel, 0)).toMatchObject([{ vertex: { pointIndex: 0 } }]);
    const hit = map.editing.nearestVertex(pixel)!;
    expect(hit.vertex).toMatchObject({ pointIndex: 0 });
    await map.editing.beginVertex(hit);
    map.editing.preview([2, 0]);
    await map.editing.finish();
    expect(map.features.get(hit.feature, { geometry: true }).geometry).toMatchObject({
      coordinates: [
        [2, 0],
        [1.27, 0],
      ],
    });
  } finally {
    await map.dispose();
  }
});

async function open(pointLod?: false | { cellSize: number }) {
  const probe = frameProbe(400, 300);
  const map = await createViewer({
    container: probe.container,
    renderer: 'canvas2d',
    extent: [-4, -3, 4, 3],
    crs: 'EPSG:4326',
    pixelRatio: 2,
    autoResize: false,
  });
  const { canvas } = probe.bind(map);
  const { api, calls } = probe.contexts.get(canvas)!;
  const point = (id: number, values: number[]) => ({
    type: 'Feature' as const,
    id,
    properties: { rank: id },
    geometry: { type: 'MultiPoint' as const, coordinates: values.map((x) => [x, 0]) },
  });
  await map.addSource('sites', {
    type: 'vector',
    data: {
      type: 'FeatureCollection',
      features: [
        point(11, [-1.9]),
        point(22, [12, -1.8, -1.2, 1.25, 1.26]),
        point(33, [12, -1.4, 2.25]),
      ],
    },
  });
  map.addLayer({
    type: 'circle',
    id: 'dots',
    source: 'sites',
    pointLod,
    filter: ['>', ['get', 'rank'], 11],
    paint: { 'circle-radius': 2, 'circle-color': '#123456' },
  });
  probe.flush();
  const hit = (x: number, tolerance = 0) => map.queryRenderedFeatures(map.project(x, 0), tolerance);
  return { map, hit, api, calls, ...probe };
}

it('selects visible components after filtering, retains full row identity and excludes suppressed siblings from pixel queries', async () => {
  const { map, api, hit, flush } = await open({ cellSize: 50 });
  try {
    expect(api.arc.mock.calls.map(([x]) => x)).toEqual(
      [-1.8, 1.25, 2.25].map((x) => expect.closeTo(map.project(x, 0)[0], 9)),
    );
    expect(hit(1.25)).toMatchObject([{ feature: { featureId: 22 }, vertex: { pointIndex: 3 } }]);
    expect(hit(2.25)).toMatchObject([{ feature: { featureId: 33 }, vertex: { pointIndex: 2 } }]);
    expect(hit(-1.2)).toEqual([]);
    expect(hit(-1.2, 32)).toMatchObject([
      { feature: { featureId: 22 }, vertex: { pointIndex: 1 } },
    ]);
    const layer = { sourceId: 'sites', dataLayerId: map.getSource('sites')!.getLayers()[0].id };
    expect(
      map.workspace.services
        .require('query')
        .features(layer, { bounds: [-1.21, -0.01, -1.19, 0.01] }).count,
    ).toBe(1);
    map.setFilter('dots', undefined);
    flush();
    expect(hit(-1.9)).toMatchObject([{ feature: { featureId: 11 }, vertex: { pointIndex: 0 } }]);
    expect(hit(-1.8)).toEqual([]);
    expect(hit(1.25)).toMatchObject([{ feature: { featureId: 22 }, vertex: { pointIndex: 3 } }]);
  } finally {
    await map.dispose();
  }
});

it('reuses an identical logical view, including the original submitted counts', async () => {
  const { map, flush } = await open({ cellSize: 50 });
  try {
    const stats = () => map.rendering.stats().pointLod;
    expect(stats()).toMatchObject({ builds: 1, cacheHits: 0, candidates: 6, submitted: 3 });
    map.rendering.requestRender();
    flush();
    expect(stats()).toMatchObject({ builds: 1, cacheHits: 1, candidates: 6, submitted: 3 });
    map.setFilter('dots', undefined);
    flush();
    expect(stats()).toMatchObject({ builds: 2, cacheHits: 1, candidates: 7, submitted: 3 });
    map.jumpTo({ center: [1, 0], scale: 50 });
    flush();
    expect(stats()).toMatchObject({ builds: 3, cacheHits: 1, candidates: 7, submitted: 3 });
    map.setLayerVisibility('dots', false);
    flush();
    expect(stats()).toMatchObject({ candidates: 0, submitted: 0 });
  } finally {
    await map.dispose();
  }
});

it('keeps winners in source order across dynamic paint batches and source-specific styling', async () => {
  const { map, flush, api, calls, hit } = await open({ cellSize: 50 });
  try {
    calls.length = 0;
    api.arc.mockClear();
    map.setPaintProperty('dots', 'circle-color', [
      'match',
      ['get', 'rank'],
      22,
      '#aa0000',
      '#0000aa',
    ]);
    flush();
    expect(calls).toEqual(['#aa0000', '#aa0000', '#0000aa']);
    expect(api.arc).toHaveBeenCalledTimes(3);
    expect(hit(-1.4)).toEqual([]);
    expect(hit(2.25)).toMatchObject([{ feature: { featureId: 33 }, vertex: { pointIndex: 2 } }]);
    map.setFilter('dots', ['>', ['get', 'rank'], 22]);
    flush();
    expect(hit(-1.4)).toMatchObject([{ feature: { featureId: 33 }, vertex: { pointIndex: 1 } }]);
    expect(hit(1.25)).toEqual([]);
    expect(map.rendering.stats().pointLod).toMatchObject({ candidates: 2, submitted: 2 });
  } finally {
    await map.dispose();
  }
});

it('counts one shared icon until load and the following presentation, releasing abandoned icons', async () => {
  const images: Icon[] = [];
  class Icon {
    complete = false;
    naturalWidth = 8;
    naturalHeight = 8;
    onload?: () => void;
    removeAttribute = vi.fn();
    constructor() {
      images.push(this);
    }
  }
  vi.stubGlobal('Image', Icon);
  const { map, flush, api } = await open({ cellSize: 50 });
  const show = (url?: string) => {
    map.applyStyle('dots', {
      id: 'dots',
      type: 'circle',
      source: 'sites',
      icon: url ? { url } : undefined,
    });
    flush();
  };
  try {
    show('/marker.png');
    expect(map.rendering.stats().pending).toBe(1);
    expect(images).toHaveLength(1);
    images[0].complete = true;
    images[0].onload!();
    expect(map.rendering.stats().pending).toBe(1);
    flush();
    expect(map.rendering.stats().pending).toBe(0);
    expect(api.drawImage).toHaveBeenCalled();
    show('/another.png');
    expect(map.rendering.stats().pending).toBe(1);
    show();
    expect(images[1].removeAttribute).toHaveBeenCalledWith('src');
    expect(map.rendering.stats().pending).toBe(0);
  } finally {
    await map.dispose();
  }
});

it('uses the same selected components for sprite draws and rotated sprite hit tests', async () => {
  const removeAttribute = vi.fn();
  vi.stubGlobal(
    'Image',
    class {
      removeAttribute = removeAttribute;
      complete = true;
      naturalWidth = 8;
      naturalHeight = 8;
    },
  );
  const { map, hit, flush, api } = await open({ cellSize: 50 });
  try {
    map.applyStyle('dots', {
      id: 'dots',
      type: 'circle',
      source: 'sites',
      pointLod: { cellSize: 50 },
      filter: ['>', ['get', 'rank'], 11],
      icon: { url: '/marker.png', size: [8, 8], anchor: [0.5, 0.5], rotation: 35 },
    });
    flush();
    expect(api.drawImage).toHaveBeenCalledTimes(3);
    expect(api.translate.mock.calls.map(([x]) => x)).toEqual(
      [-1.8, 1.25, 2.25].map((x) => expect.closeTo(map.project(x, 0)[0], 9)),
    );
    expect(hit(1.25)).toMatchObject([{ feature: { featureId: 22 }, vertex: { pointIndex: 3 } }]);
    expect(hit(1.26)).toMatchObject([{ feature: { featureId: 22 }, vertex: { pointIndex: 3 } }]);
    expect(hit(2.25)).toMatchObject([{ feature: { featureId: 33 }, vertex: { pointIndex: 2 } }]);
    expect(hit(-1.2)).toEqual([]);
  } finally {
    await map.dispose();
  }
  expect(removeAttribute).toHaveBeenCalledWith('src');
});
it.each([undefined, false] as const)(
  'retains full MultiPoint detail with pointLod=%s',
  async (lod) => {
    const { map, api, hit } = await open(lod);
    try {
      expect(api.arc).toHaveBeenCalledTimes(8);
      expect(hit(-1.2)).toMatchObject([{ feature: { featureId: 22 }, vertex: { pointIndex: 2 } }]);
      expect(hit(-1.4)).toMatchObject([{ feature: { featureId: 33 }, vertex: { pointIndex: 1 } }]);
    } finally {
      await map.dispose();
    }
  },
);

it('draws only the submitted coordinate offsets into GPU meshes and releases every resident on unload', () => {
  const layer = {
    id: 'sites',
    name: 'sites',
    sourceId: 's',
    layout: 'XY',
    geometry_type: 'point',
    featureIds: [44, 99],
    shapes: {
      featureOffsets: Uint32Array.of(0, 5003, 5005),
      xx: Float64Array.from([90, 0, 0.1, ...Array<number>(4999).fill(0.2), 2, 0.3, 4]),
      yy: new Float64Array(5005),
    },
  } as const;
  const data = { kind: 'vector', id: 'native', name: 'native', layers: [layer], info: {} } as const;
  const index = new DatasetSpatialIndex({ ...data, layers: [layer] });
  const device = deviceProbe();
  const cache = new DatasetMeshes(device.gpu);
  const lod = new PointLodCache();
  const spec = { id: 'markers', source: 's', type: 'circle', pointLod: { cellSize: 10 } } as const;
  const entry: SceneVector = { index, spec, layer };
  const view = { width: 100, height: 100, box: [-5, -5, 5, 5] as const };
  const draw = (input: SceneVector = entry) => {
    lod.begin();
    cache.begin();
    try {
      const batches = vectorStyle(input, view, lod).batches();
      return batches.flatMap((batch) =>
        cache.get(index, layer, index.partition(layer, true), 0, batch),
      );
    } finally {
      cache.end();
    }
  };
  try {
    const first = draw();
    expect(first).toMatchObject([{ kind: 'point', count: 3 }]);
    expect(device.inputs[0].vertices).toEqual(Float32Array.of(0, 0, 0, 0, 2, 0, 0, 0, 4, 0, 0, 0));
    expect(lod.stats()).toMatchObject({ builds: 1, cacheHits: 0, candidates: 5004, submitted: 3 });
    expect(draw()[0]).toBe(first[0]);
    expect(cache.stats()).toMatchObject({ hits: 1, builds: 1 });
    expect(device.update).not.toHaveBeenCalled();
    expect(lod.stats().cacheHits).toBe(1);
    expect(draw({ ...entry, spec: { ...spec, pointLod: false } })).toMatchObject([{ count: 5005 }]);
    expect(draw()).toMatchObject([{ count: 3 }]);
    expect(cache.stats()).toMatchObject({ hits: 1, builds: 3 });
    const revision = index.revision;
    index.update(index.dataset, { rows: new Map([[layer.id, [0]]]) });
    expect(index.revision).toBeGreaterThan(revision);
    expect(draw()).toMatchObject([{ count: 3 }]);
    expect(lod.stats()).toMatchObject({ builds: 2, cacheHits: 2 });
    expect(cache.stats()).toMatchObject({ hits: 1, builds: 4 });
    expect(device.gpu.stats.liveBufferBytes).toBeGreaterThan(0);
    index.dispose();
    expect(device.gpu.stats.liveBufferBytes).toBe(0);
    cache.dispose();
    expect(device.released).toHaveBeenCalledTimes(device.device.createBuffer.mock.calls.length);
  } finally {
    cache.dispose();
    index.dispose();
  }
});
