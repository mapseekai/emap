import { expect, it } from 'vitest';
import { createArcCollection } from '../../../src/domain/data/arcs';
import type { VectorDataset, DataLayer } from '../../../src/domain/data/dataset';
import { DatasetSpatialIndex } from '../../../src/engine/query/spatial/dataset-index';
import { datasetGeometry } from '../../../src/engine/rendering/luma/dataset-geometry';
import { DisplayGeometry } from '../../../src/engine/rendering/geometry/display-geometry';
import { DatasetMeshes } from '../../../src/engine/rendering/luma/dataset-meshes';
import { GpuRenderer } from '../../../src/integrations/luma/gpu-renderer';

it('keeps display simplification and pixel deduplication private to each camera, including reversed zero', () => {
  const layer: DataLayer = {
    id: 'r',
    name: 'road',
    sourceId: 'roads',
    geometry_type: 'polyline',
    layout: 'XY',
    featureIds: ['road'],
    shapes: {
      featureOffsets: Uint32Array.of(0, 1),
      partOffsets: Uint32Array.of(0, 1),
      arcIds: Int32Array.of(-1),
    },
  };
  const arcs = createArcCollection(
    Uint32Array.of(5),
    Float64Array.of(0, 0.1, 1, 2, 4),
    Float64Array.of(0, 0.1, 0, 0.2, 0),
  );
  const dataset: VectorDataset = {
    kind: 'vector',
    id: 'd',
    name: 'd',
    info: {},
    layers: [layer],
    arcs,
  };
  const index = new DatasetSpatialIndex(dataset);
  const a = new DisplayGeometry(),
    b = new DisplayGeometry();
  const frame = { box: [0, 0, 100, 100] as const, width: 100, height: 100 };
  const options = a.resolve(index, frame);
  const draw = (paint: typeof options) =>
    datasetGeometry(dataset, layer, index.partition(layer), 0, paint)[0].segmentCount;
  expect(draw(options)).toBe(4);
  a.setLod({ pixelTolerance: 0.5 });
  const coarse = a.resolve(index, frame);
  expect(draw(coarse)).toBe(1);
  expect(draw(b.resolve(index, frame))).toBe(4);
  expect(index.pick(layer, 2, 0.2, 0)[0]).toMatchObject({ arcId: 0, offset: 3 });
  expect(arcs.zz).toBeUndefined();
  expect(coarse.display).toMatchObject({ original: 5, displayed: 2, threshold: 0.5 });
  expect(a.resolve(index, frame)).toBe(coarse);
  expect(
    a.resolve(index, { ...frame, width: 10000, height: 10000 }).display.generation,
  ).toBeGreaterThan(coarse.display.generation);
  expect(draw(a.resolve(index, { ...frame, width: 10000, height: 10000 }))).toBe(4);
  a.setLod(false);
  a.setScreenFiltering(true);
  const snapped = a.resolve(index, frame);
  expect(draw(snapped)).toBe(3);
  expect(snapped.display.displayed).toBe(5);
  expect(draw(b.resolve(index, frame))).toBe(4);
  expect(() => a.setLod({ pixelTolerance: -1 })).toThrow();
  arcs.yy[3] = 2;
  index.update(dataset, { arcs: [0] });
  a.setLod({ pixelTolerance: 0.5 });
  expect(draw(a.resolve(index, frame))).toBeGreaterThan(1);
  index.dispose();
});

function device() {
  const gpu: GpuRenderer = Object.assign(Object.create(GpuRenderer.prototype), {
    device: { createBuffer: () => ({ write() {}, destroy() {} }) },
    meshes: new Set(),
    stats: { uploads: 0, uploadedBytes: 0, liveBufferBytes: 0 },
  });
  return { gpu, cache: new DatasetMeshes(gpu), camera: new DisplayGeometry() };
}

it('keeps unrelated chunks resident in two views after an edit to a shared arc', () => {
  const size = 3073;
  const offsets = Uint32Array.from({ length: size + 1 }, (_, i) => i);
  const layer: DataLayer = {
    id: 'roads',
    name: 'roads',
    sourceId: 'r',
    geometry_type: 'polyline',
    layout: 'XY',
    featureIds: Array.from({ length: size }, (_, i) => String(i)),
    shapes: {
      featureOffsets: offsets,
      partOffsets: offsets,
      arcIds: Int32Array.from({ length: size }, (_, i) => (i % 2) + 1),
    },
  };
  layer.shapes.arcIds[0] = 0;
  layer.shapes.arcIds[1024] = -1;
  const arcs = createArcCollection(
    Uint32Array.of(3, 3, 3),
    Float64Array.of(0, 0.1, 2, 3, 4, 5, 6, 7, 8),
    Float64Array.of(0, 0.1, 0, 0, 0.2, 0, 0, 2, 0),
  );
  const dataset: VectorDataset = {
    kind: 'vector',
    id: 'd',
    name: 'd',
    info: {},
    layers: [layer],
    arcs,
  };
  const index = new DatasetSpatialIndex(dataset);
  const a = device(),
    b = device();
  const lod = { pixelTolerance: 0.5 };
  a.camera.setLod(lod);
  b.camera.setScreenFiltering(true);
  const frame = { box: [0, 0, 100, 100] as const, width: 100, height: 100 };
  function render({ camera, cache }: ReturnType<typeof device>) {
    const selection = camera.resolve(index, frame);
    const layout = index.partition(layer);
    cache.begin();
    const meshes = Array.from(layout.versions, (_, id) =>
      cache.get(index, layer, layout, id, selection),
    );
    cache.end();
    return { ...selection, meshes };
  }
  const before = [render(a), render(b)];
  expect(before[0].meshes).toHaveLength(4);
  expect(before[0].display.displayed).toBe(7);
  expect(before[1].display.displayed).toBe(9);
  const edited = { ...arcs, yy: arcs.yy.slice() };
  edited.yy[1] = 1;
  index.update({ ...dataset, arcs: edited }, { arcs: [0] });
  for (const [i, view] of [a, b].entries()) {
    const after = render(view);
    expect(after.display.generation).toBeGreaterThan(before[i].display.generation);
    expect(after.omitted?.[1]).toBe(0);
    expect(before[i].omitted?.[1]).toBe(1);
    expect(view.cache.stats()).toMatchObject({ hits: 2, builds: 6 });
    expect(after.meshes[2]).toBe(before[i].meshes[2]);
    expect(after.meshes[3]).toBe(before[i].meshes[3]);
    const fresh = device();
    fresh.camera.setLod(i ? false : lod);
    fresh.camera.setScreenFiltering(i === 1);
    const rebuilt = render(fresh);
    expect(after.omitted).toEqual(rebuilt.omitted);
    expect(after.display.displayed).toBe(rebuilt.display.displayed);
    expect(after.meshes.map(([mesh]) => mesh.count)).toEqual(
      rebuilt.meshes.map(([mesh]) => mesh.count),
    );
    fresh.cache.dispose();
    expect(fresh.gpu.stats.liveBufferBytes).toBe(0);
  }
  a.camera.setScreenFiltering(true);
  render(a);
  expect(a.cache.stats().builds).toBe(10);
  a.camera.setLod(false);
  render(a);
  expect(a.cache.stats().builds).toBe(14);
  a.cache.dispose();
  expect(a.gpu.stats.liveBufferBytes).toBe(0);
  expect(b.gpu.stats.liveBufferBytes).toBeGreaterThan(0);
  index.clear();
  expect(b.gpu.stats.liveBufferBytes).toBe(0);
  render(b);
  expect(b.cache.stats().builds).toBe(10);
  b.cache.dispose();
  expect(b.gpu.stats.liveBufferBytes).toBe(0);
  index.dispose();
});

it('rebuilds all variants when thresholds, topology or revision coverage change', () => {
  const supplied = Float64Array.of(Infinity, 1, Infinity, Infinity, 1, Infinity);
  const arcs = createArcCollection(
    Uint32Array.of(3, 3),
    Float64Array.of(0, 1, 2, 3, 4, 5),
    Float64Array.of(0, 1, 0, 0, 1, 0),
    supplied,
  );
  const dataset: VectorDataset = {
    id: 'lines',
    kind: 'vector',
    name: 'lines',
    info: {},
    layers: [],
    arcs,
  };
  const index = new DatasetSpatialIndex(dataset);
  const camera = new DisplayGeometry();
  camera.setLod({ pixelTolerance: 0.5 });
  const frame = { box: [0, 0, 100, 100] as const, width: 100, height: 100 };
  let previous = camera.resolve(index, frame);
  function invalidated(width = 100) {
    const next = camera.resolve(index, { ...frame, width });
    expect(next.geometryGeneration).toBeGreaterThan(previous.geometryGeneration);
    previous = next;
    return next;
  }
  supplied[4] = 0.1;
  index.update(dataset, { arcs: [0] });
  expect(invalidated().omitted?.[4]).toBe(1);
  arcs.zz = new Float64Array(6).fill(Infinity);
  index.update(dataset, { arcs: [0] });
  expect(invalidated().display.displayed).toBe(6);
  delete arcs.zz;
  index.update(dataset, { arcs: [0] });
  invalidated();
  arcs.yy[1] = 0;
  index.update(dataset, { arcs: [0] });
  const straight = camera.resolve(index, frame);
  expect(straight.omitted?.[1]).toBe(1);
  expect(straight.geometryGeneration).toBe(previous.geometryGeneration);
  previous = straight;
  arcs.yy[4] = 0;
  index.update(dataset, { arcs: [1] });
  index.update(dataset, { arcs: [0] });
  expect(invalidated().omitted?.[4]).toBe(1);
  arcs.ii = Uint32Array.of(0, 4);
  arcs.nn = Uint32Array.of(4, 2);
  index.update(dataset, { arcs: [0] });
  expect(invalidated().omitted?.[4]).toBe(0);
  index.update(dataset);
  invalidated();
  index.clear();
  invalidated();
  invalidated(1000);
  index.dispose();
});
