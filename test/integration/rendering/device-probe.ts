import type { AffineTransform } from '../../../src/domain/geo/transform';
import { vi } from 'vitest';
import { createArcCollection } from '../../../src/domain/data/arcs';
import type { VectorDataset, DataLayer } from '../../../src/domain/data/dataset';
import {
  DatasetSpatialIndex,
  type SpatialOptions,
} from '../../../src/engine/query/spatial/dataset-index';
import { GpuRenderer } from '../../../src/integrations/luma/gpu-renderer';
import type { GeometryBuffer } from '../../../src/domain/geometry/mesh';

export function parcels(rows = 2, options: SpatialOptions = {}) {
  const vertical = Array.from({ length: rows + 1 }, (_, i) => [
    [i, 0],
    [i, 1],
  ]);
  const boundary = Array.from({ length: rows }, (_, i) => [
    [
      [i, 0],
      [i + 1, 0],
    ],
    [
      [i, 1],
      [i + 1, 1],
    ],
  ]).flat();
  const paths = [...vertical, ...boundary];
  const xy = paths.flat();
  const arcs = createArcCollection(
    Uint32Array.from(paths, (path) => path.length),
    Float64Array.from(xy, ([x]) => x),
    Float64Array.from(xy, ([, y]) => y),
  );
  const area: DataLayer = {
    id: 'land',
    sourceId: 'lot',
    geometry_type: 'polygon',
    layout: 'XY',
    name: 'land',
    featureIds: Uint32Array.from({ length: rows }, (_, i) => i),
    shapes: {
      featureOffsets: Uint32Array.from({ length: rows + 1 }, (_, i) => i),
      partOffsets: Uint32Array.from({ length: rows + 1 }, (_, i) => i * 4),
      arcIds: Int32Array.from(
        Array.from({ length: rows }, (_, i) => [
          rows + 1 + i * 2,
          i + 1,
          ~(rows + 2 + i * 2),
          ~i,
        ]).flat(),
      ),
    },
  };
  const borders: DataLayer = {
    ...area,
    id: 'boundary',
    geometry_type: 'polyline',
    name: 'boundary',
  };
  const dataset: VectorDataset = {
    kind: 'vector',
    id: 'district',
    name: 'parcels',
    layers: [area, borders],
    arcs,
    info: {},
  };
  const index = new DatasetSpatialIndex(dataset, options);
  return { arcs, area, borders, dataset, index };
}
/** Real native mesh allocation and byte-range comparison. Only the device and its command encoder are substituted. */
export function deviceProbe() {
  const writes = vi.fn<(data: ArrayBufferView, offset?: number) => void>();
  const released = vi.fn<(id: number) => void>();
  let sequence = 0;
  const createBuffer = vi.fn(() => {
    const id = ++sequence;
    return { write: writes, destroy: () => released(id) };
  });
  const device = { createBuffer, isLost: false, type: 'webgpu' };
  const port = {
    device,
    meshes: new Set(),
    disposed: false,
    lost: false,
    stats: { uploads: 0, uploadedBytes: 0, liveBufferBytes: 0 },
    gpuTimings: [],
    gpuTimingFailures: [],
    resize: vi.fn(),
    begin: vi.fn((_matrix: AffineTransform) => true),
    end: vi.fn(),
    drawMesh: vi.fn(),
    drawImage: vi.fn(),
    forgetImage: vi.fn(),
    dispose: vi.fn(),
    enableTiming: vi.fn(),
    probeCompletion: vi.fn(),
  };
  const gpu: GpuRenderer = Object.assign(Object.create(GpuRenderer.prototype), port);
  Object.defineProperties(gpu, {
    memoryStats: { get: () => ({ geometryBufferBytes: port.stats.liveBufferBytes }) },
    timestampSupported: { value: false },
  });
  const inputs: GeometryBuffer[] = [];
  const createMesh = vi.spyOn(gpu, 'createMesh').mockImplementation((buffer) => {
    inputs.push(buffer);
    return GpuRenderer.prototype.createMesh.call(gpu, buffer);
  });
  const destroy = vi.spyOn(gpu, 'destroyMesh');
  const update = vi.spyOn(gpu, 'updateMesh');
  return { gpu, inputs, destroy, update, createMesh, writes, released, ...port };
}
