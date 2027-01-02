import { provideContributions } from './extensions';
export {
  createOperationsPlugin,
  type WorkspaceOperation,
  type OperationKey,
  type OperationInput,
  type OperationOutput,
  type OperationContribution,
} from './extensions';
import type { WorkerRuntime } from '@mapseekai/tasklane';
import { defineComponent } from 'cordis';
import { attributeDefinitions } from '../../../engine/operations/analysis/attributes';
import { computeDefinitions } from '../../../engine/operations/analysis/compute';
import { directoryDefinitions } from '../../../engine/operations/analysis/directory';
import { geometryDefinitions } from '../../../engine/operations/analysis/geometry';
import { type AnalysisContext, authorize, fresh } from '../../../engine/operations/analysis/scope';
import { createGeometryOperations } from '../../../engine/operations/geoprocessing/catalog';
import { OperationRegistry } from '../../../engine/operations/registry';
import { publishFor } from '../../composition/services';
import type { OperationMap } from '../../contracts';
import { computePlugin } from '../compute/plugin';
import { defaultDataAdapters } from '../data/adapters';
import { mutationPlugin } from '../editing/mutation';
import { dataPreset } from '../workspace/data';

export { OperationRegistry };
export type { RegistryOptions, OperationScheduler } from '../../../engine/operations/registry';
export { createEmapWorkerRuntime } from '../../../integrations/tasklane/runtime';
export type {
  EmapWorkerPool,
  EmapWorkerRuntimeOptions,
} from '../../../integrations/tasklane/runtime';
export type {
  OperationDefinition,
  OperationDescriptor,
  RegisteredOperations,
} from '../../../domain/operations/contract';

export interface AnalysisOptions {
  readonly memoryBytes?: number;
  readonly workerRuntime?: WorkerRuntime;
}

/** Workspace operations share scheduling and write authority, even across independent maps. */
export function createAnalysisPlugin(options: AnalysisOptions = {}) {
  return defineComponent({
    name: 'workspace.operations',
    provides: ['operations'],
    inject: ['workspaceData', 'mutationCoordinator', 'compute'],
    apply(ctx) {
      const { catalog, access, readers } = ctx.workspaceData;
      const registry = new OperationRegistry<AnalysisContext>({
        scheduler: catalog.resources,
        authorize,
        fresh,
        memoryBytes: Math.min(options.memoryBytes ?? catalog.memory.limit, catalog.memory.limit),
        claimMemory: (bytes) => catalog.memory.claim('message', bytes),
      });
      const { workerRuntime } = options;
      const geometry = createGeometryOperations(
        workerRuntime
          ? async () => (await import('./geometry-operation')).createGeometryWorker(workerRuntime)
          : () => import('../../../integrations/mapshaper/geoprocessing/execute'),
        defaultDataAdapters,
      );
      const release = [
        ...geometryDefinitions(registry, geometry),
        ...directoryDefinitions(registry),
        ...computeDefinitions(registry),
        ...attributeDefinitions(registry),
      ];
      ctx.effect(() => () => {
        for (const unregister of release) unregister();
      });
      provideContributions(ctx, registry);
      publishFor(ctx, 'operations', (token) => {
        const caller = access.caller(token);
        const context: AnalysisContext = {
          catalog,
          access,
          caller,
          readers,
          adapters: defaultDataAdapters,
          mutation: ctx.mutationCoordinator,
          compute: ctx.compute,
          results: new Map(),
          worker: !!workerRuntime,
        };
        return registry.bind<OperationMap>(context, () => caller.signal);
      });
    },
  });
}
export const analysisPlugin = createAnalysisPlugin();
export const analysisPreset = {
  workspace: [...dataPreset.workspace, mutationPlugin, computePlugin, analysisPlugin],
} as const;
