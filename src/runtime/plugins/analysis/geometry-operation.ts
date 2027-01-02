import type { WorkerRuntime, TaskHandle } from '@mapseekai/tasklane';
import { datasetBudget } from '../../worker/dataset-budget';
import { taskValue, IMPORT_BYTES } from '../../../integrations/tasklane/runtime';
import type { GeometryLoader } from '../../../engine/operations/geoprocessing/catalog';
import {
  datasetPages,
  readGeometryPages,
  type GeometryPages,
} from '../../../engine/compute/worker-pages';

type GeometryPayload = Awaited<ReturnType<GeometryLoader>>;

export function createGeometryWorker(runtime: WorkerRuntime): GeometryPayload {
  return {
    async processGeometry(input, command, options, signal) {
      signal?.throwIfAborted();
      const revision = crypto.randomUUID();
      const estimate = datasetBudget(input, revision, options);
      const scope = runtime.createScope('geometry.' + command);
      try {
        const handle = scope.enqueuePrepared('geometryOperation', {
          pool: 'mapshaper',
          group: revision,
          cancellation: 'terminate',
          signal,
          budget: { inputBytes: estimate, outputBytes: IMPORT_BYTES, scratchBytes: IMPORT_BYTES },
          preparationScratchBytes: estimate,
          executionTimeoutMs: 120000,
          prepareAsync: async ({ signal }) => {
            const pages = datasetPages(input, revision, estimate, signal);
            return {
              payload: { pages, revision, command, options },
              transfer: pages.map((page) => page.buffer),
            };
          },
        }) as TaskHandle<GeometryPages>;
        const result = await taskValue(handle, (reply) => {
          signal?.throwIfAborted();
          return readGeometryPages(reply);
        });
        signal?.throwIfAborted();
        return result;
      } finally {
        await scope.dispose();
      }
    },
  };
}
