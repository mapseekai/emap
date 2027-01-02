import { expect, it, vi } from 'vitest';
import { createArcCollection, refreshArcBounds } from '../../../src/domain/data/arcs';
import type { VectorDataset, DataLayer } from '../../../src/domain/data/dataset';
import { DatasetSpatialIndex } from '../../../src/engine/query/spatial/dataset-index';
import { DatasetMeshes } from '../../../src/engine/rendering/luma/dataset-meshes';
import { GpuRenderer } from '../../../src/integrations/luma/gpu-renderer';
import { datasetGeometry } from '../../../src/engine/rendering/luma/dataset-geometry';
import { flatPolygonGeometry } from '../../../src/engine/rendering/luma/flat-polygon';
import { vectorStyle } from '../../../src/engine/rendering/scene/vector';
import { createDataTable } from '../../../src/domain/data/table';
import { DatasetPainter } from '../../../src/engine/rendering/geometry/dataset-painter';

function display() {
  const paths = {
    featureOffsets: Uint32Array.of(0, 1),
    partOffsets: Uint32Array.of(0, 1),
    arcIds: Int32Array.of(-1),
  };
  const line: DataLayer = {
    id: 'line',
    sourceId: 'a',
    name: 'line',
    geometry_type: 'polyline',
    layout: 'XY',
    featureIds: ['line'],
    shapes: paths,
  };
  const area: DataLayer = {
    ...line,
    id: 'area',
    sourceId: 'b',
    geometry_type: 'polygon',
    shapes: {
      ...paths,
      featureOffsets: Uint32Array.of(0, 2),
      partOffsets: Uint32Array.of(0, 1, 2),
      arcIds: Int32Array.of(0, -2),
    },
  };
  const arcs = createArcCollection(
    Uint32Array.of(5, 5),
    Float64Array.of(0, 10, 10, 0, 0, 2, 3, 3, 2, 2),
    Float64Array.of(0, 0, 10, 10, 0, 2, 2, 3, 3, 2),
    Float64Array.of(Infinity, 2, 8, 1, Infinity, Infinity, Infinity, Infinity, Infinity, Infinity),
  );
  const dataset: VectorDataset = {
    id: 'joint',
    name: 'sample',
    kind: 'vector',
    info: {},
    arcs,
    layers: [line, area],
  };
  return { dataset, index: new DatasetSpatialIndex(dataset), line, area, arcs };
}

function device() {
  const writes = vi.fn(),
    destroy = vi.fn();
  const gpu: GpuRenderer = Object.assign(Object.create(GpuRenderer.prototype), {
    device: { createBuffer: () => ({ write: writes, destroy }) },
    meshes: new Set(),
    disposed: false,
    lost: false,
    stats: { uploads: 0, uploadedBytes: 0, liveBufferBytes: 0 },
  });
  const cache = new DatasetMeshes(gpu);
  return { cache, gpu, writes, destroy };
}

it('commits a shared arc to both feature layouts and updates only changed ranges on each device', () => {
  const { dataset, index, line, area, arcs } = display();
  const a = device(),
    b = device();
  const render = (cache: typeof a.cache) => {
    cache.begin();
    try {
      for (const layer of [line, area]) {
        const layout = index.partition(layer);
        for (const id of layout.visible([-1, -1, 50, 50])) cache.get(index, layer, layout, id, {});
      }
    } finally {
      cache.end();
    }
  };
  render(a.cache);
  render(b.cache);
  const first = a.gpu.stats.uploadedBytes;
  expect(first).toBeGreaterThan(0);
  render(a.cache);
  expect(a.gpu.stats.uploadedBytes).toBe(first);
  expect(a.cache.stats().hits).toBe(2);
  arcs.xx[1] = 11;
  refreshArcBounds(arcs, 0);
  index.update(dataset, { arcs: [0] });
  expect(index.search(line, [11, 0, 11, 0])).toEqual([0]);
  expect(index.search(area, [11, 0, 11, 0])).toEqual([0]);
  render(a.cache);
  expect(a.cache.stats().rangeBytes).toBeGreaterThan(0);
  expect(a.cache.stats().rangeBytes).toBeLessThan(first);
  expect(b.gpu.stats.uploadedBytes).toBe(first);
  render(b.cache);
  expect(a.gpu.stats.uploadedBytes).toEqual(b.gpu.stats.uploadedBytes);
  a.cache.dispose();
  expect(a.gpu.stats.liveBufferBytes).toBe(0);
  expect(b.gpu.stats.liveBufferBytes).toBe(first);
  b.cache.dispose();
  expect(b.gpu.stats.liveBufferBytes).toBe(0);
  expect(b.destroy.mock.calls.length).toBeGreaterThan(1);
});
it('retains holes through triangulation and keeps both maps independent of display threshold', () => {
  const { dataset, index, line, area, arcs } = display();
  const [fill] = datasetGeometry(dataset, area, index.partition(area), 0, { stroke: 'none' });
  let total = 0;
  const coords = fill.vertices;
  if (!fill.indices) throw new Error('Missing triangulation');
  for (let i = 0; i < fill.count; i += 3) {
    const x = fill.indices[i] * 4,
      y = fill.indices[i + 1] * 4,
      z = fill.indices[i + 2] * 4;
    total +=
      Math.abs(
        (coords[y] - coords[x]) * (coords[z + 1] - coords[x + 1]) -
          (coords[y + 1] - coords[x + 1]) * (coords[z] - coords[x]),
      ) / 2;
  }
  expect(total).toBe(99);
  const layout = index.partition(line);
  const [coarse] = datasetGeometry(dataset, line, layout, 0, { threshold: 4 });
  const [fine] = datasetGeometry(dataset, line, layout, 0, { threshold: 0 });
  expect(fine.segmentCount).toBe(4);
  expect(coarse.segmentCount).toBe(2);
  expect(arcs.zz?.[1]).toBe(2);
});
it('packs simple polygons and general multi-ring meshes in row order, preserving both halves of each coordinate', () => {
  const { dataset, index, area, arcs } = display();
  if (area.geometry_type !== 'polygon') throw new Error('Expected an area layer');
  arcs.xx[1] = 10.000000001;
  const mixed: DataLayer = {
    ...area,
    featureIds: ['first', 'middle', 'last'],
    shapes: {
      featureOffsets: Uint32Array.of(0, 1, 3, 4),
      partOffsets: Uint32Array.of(0, 1, 2, 3, 4),
      arcIds: Int32Array.of(0, 0, 1, -2),
    },
  };
  const [mesh] = datasetGeometry(dataset, mixed, index.partition(area), 0, {
    rows: [0, 1, 2],
    stroke: 'none',
  });
  const points = new Float64Array(30);
  for (let i = 0; i < 15; i++) {
    const at = i < 10 ? i : 19 - i;
    points[2 * i] = arcs.xx[at];
    points[2 * i + 1] = arcs.yy[at];
  }
  const outer = flatPolygonGeometry(points, Uint32Array.of(0, 5));
  const hole = flatPolygonGeometry(points, Uint32Array.of(0, 5, 10));
  const reverse = flatPolygonGeometry(points, Uint32Array.of(10, 15));
  expect(mesh.vertices).toEqual(
    Float32Array.from([...outer.vertices, ...hole.vertices, ...reverse.vertices]),
  );
  expect(mesh.indices).toEqual(
    Uint32Array.from([
      ...(outer.indices ?? []),
      ...Array.from(hole.indices ?? [], (i) => i + 5),
      ...Array.from(reverse.indices ?? [], (i) => i + 15),
    ]),
  );
  index.dispose();
});
it('rejects an older job that finishes inside an edit callback and evicts under a small budget', () => {
  const { dataset, index, line } = display();
  const { gpu } = device();
  const cache = new DatasetMeshes(gpu, 1);
  const layout = index.partition(line);
  cache.begin();
  expect(
    cache.get(index, line, layout, 0, {
      filter: () => {
        index.update(dataset);
        return true;
      },
    }),
  ).toHaveLength(0);
  cache.end();
  expect(gpu.stats.uploads).toBe(0);
  cache.begin();
  expect(cache.get(index, line, index.partition(line), 0, {})).toHaveLength(1);
  cache.end();
  expect(cache.stats().residentBytes).toBe(0);
  expect(gpu.stats.liveBufferBytes).toBe(0);
  cache.dispose();
});
it('uploads only selected rows to a device and retains the unfiltered fill', () => {
  const { index, area } = display();
  const { cache, gpu } = device();
  const layout = index.partition(area);
  cache.begin();
  expect(cache.get(index, area, layout, 0, { rows: [] })).toHaveLength(0);
  expect(cache.get(index, area, layout, 0, { rows: [0] })).toHaveLength(2);
  cache.end();
  expect(gpu.stats.liveBufferBytes).toBe(0);
  cache.begin();
  expect(cache.get(index, area, layout, 0, {})).toHaveLength(2);
  cache.end();
  expect(gpu.stats.liveBufferBytes).toBeGreaterThan(0);
  cache.dispose();
  index.dispose();
});
it('traces CSS-space arrow wings across reversed edges and restores independent outline opacity', () => {
  const { index, line, area } = display();
  const view = { width: 100, height: 100, box: [0, 0, 10, 10] as const };
  const moves: number[][] = [],
    alphas: number[] = [];
  const context = Object.assign(Object.create(null), {
    globalAlpha: 1,
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    setLineDash: vi.fn(),
    moveTo: (x: number, y: number) => moves.push([x, y]),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    stroke() {
      alphas.push(this.globalAlpha);
    },
    fill() {
      alphas.push(this.globalAlpha);
    },
  });
  const painter = new DatasetPainter(context);
  const style = vectorStyle(
    {
      index,
      layer: line,
      spec: {
        type: 'line',
        id: 'road',
        source: 'a',
        layout: { 'line-cap': 'square', 'line-join': 'bevel' },
        paint: { 'line-dashstyle': 'arrow-dot', 'line-arrow-size': 6, 'line-arrow-spacing': 20 },
      },
    },
    view,
  );
  painter.draw(index, line, view, style.batches()[0]);
  expect(context.lineCap).toBe('square');
  expect(context.lineJoin).toBe('bevel');
  expect(moves[0]).toEqual([0, 100]);
  expect(moves[1][1]).toBeCloseTo(84.4);
  expect(moves.length).toBeGreaterThan(10);
  for (const [fillOpacity, lineOpacity] of [[0.2, 0.8], [0.5], [0], [0.5, 0]] as const) {
    const fill = vectorStyle(
      {
        index,
        layer: area,
        spec: {
          type: 'fill',
          id: 'blocks',
          source: 'a',
          paint: { 'fill-opacity': fillOpacity, 'line-opacity': lineOpacity, 'line-color': 'red' },
        },
      },
      view,
    );
    painter.draw(index, area, view, fill.batches()[0]);
  }
  expect(alphas).toEqual([1, 0.2, 0.8, 0.5, 1, 0, 1, 0.5, 0]);
  painter.dispose();
  index.dispose();
});
it('uses feature records for both paint and hit filtering', () => {
  const { index, line } = display();
  line.data = createDataTable([{ kind: 'edge', ink: '#abcdef' }]);
  const view = { width: 100, height: 100, box: [0, 0, 10, 10] as const };
  const style = vectorStyle(
    {
      index,
      layer: line,
      spec: {
        type: 'line',
        source: 'a',
        id: 'mask',
        filter: ['==', ['get', 'kind'], 'edge'],
        paint: { 'line-color': ['get', 'ink'], 'line-width': 2 },
      },
    },
    view,
  );
  expect(style.batches()[0]).toMatchObject({ rows: [0], stroke: '#abcdef' });
  expect(index.pick(line, 5, 0, 0, style.accept)).toHaveLength(1);
  line.data.getRecordAt(0).kind = 'road';
  expect(style.batches()).toEqual([]);
  expect(index.pick(line, 5, 0, 0, style.accept)).toEqual([]);
});
