import type { WorkerRuntime } from '@mapseekai/tasklane';
import { createDataTable } from '../../../src/domain/data/table';
import type { VectorDataset } from '../../../src/domain/data/dataset';
import { createGeometryWorker } from '../../../src/runtime/plugins/analysis/geometry-operation';
import { stageGeoJSON } from '../../../src/engine/data/geojson';
import { SessionOwner, taskValue } from '../../../src/integrations/tasklane/runtime';

export function pointBatch(length: number): VectorDataset {
  return {
    kind: 'vector',
    id: 'points',
    name: 'points',
    info: {},
    layers: [
      {
        id: 'pt',
        sourceId: 'stations',
        name: 'points',
        layout: 'XY',
        geometry_type: 'point',
        featureIds: Uint32Array.from({ length }, (_, i) => i + 1),
        shapes: {
          featureOffsets: Uint32Array.from({ length: length + 1 }, (_, i) => i),
          xx: Float64Array.from({ length }, (_, i) => i / 10000),
          yy: Float64Array.from({ length }, (_, i) => -i / 10000),
        },
        data: createDataTable(Array.from({ length }, (_, value) => ({ value }))),
      },
    ],
  };
}

/** Holds a native operation's actual input, output and scratch allocations until the fake endpoint responds. */
export function startOperation(runtime: WorkerRuntime, signal: AbortSignal) {
  const { layers } = stageGeoJSON(
    {
      type: 'Feature',
      id: 'site',
      geometry: { type: 'Point', coordinates: [0, 0] },
      properties: {},
    },
    { sourceId: 'sites', layerId: 'a', name: 'sites' },
  );
  return createGeometryWorker(runtime).processGeometry(
    { kind: 'vector', id: 'a', name: 'sites', layers, info: {} },
    'buffer',
    { radius: 10 },
    signal,
  );
}

export function submitPoint(owner: SessionOwner) {
  const packet = {
    kind: 'point',
    coordinates: Float64Array.of(1, 2),
    offsets: Uint32Array.of(0, 1),
    features: Uint32Array.of(0, 1),
  };
  return taskValue(
    owner.ensureSession().enqueue('geometry', {
      priority: 'interactive',
      budget: { inputBytes: 1024, outputBytes: 2048, scratchBytes: 1024 },
      prepare: () => ({ payload: { packet, retainSources: [] } }),
    }),
  );
}
