import type { WorkerRuntime, TaskHandle } from '@mapseekai/tasklane';
import { datasetBudget, projectionBudget } from '../../worker/dataset-budget';
import { taskValue } from '../../../integrations/tasklane/runtime';
import type { projectFields } from '../../../engine/compute/exchange';
import {
  datasetPages,
  readDatasetPages,
  pageFrames,
  type FieldProjection,
} from '../../../engine/compute/worker-pages';
import { encodePage, decodePage } from '../../../engine/compute/page-codec';
import type { VectorDataset } from '../../../domain/data/dataset';
import type { SnapshotRef } from '../../../domain/data/references';

type Operation =
  | { kind: 'load'; pages: Uint8Array[] }
  | { kind: 'read'; generation: string }
  | { kind: 'project'; generation: string; selection: FieldProjection };

interface ResidentResponse {
  generation: string;
  snapshot: string;
  pages: Uint8Array[];
}

/** Reserves and captures an owned snapshot before returning. Dispose the session to release it. */
export async function retainDataset(
  runtime: WorkerRuntime,
  input: VectorDataset,
  version: SnapshotRef,
  signal?: AbortSignal,
  pool = 'mapshaper',
) {
  signal?.throwIfAborted();
  if (
    version.datasetId !== input.id ||
    !version.generation ||
    !Number.isSafeInteger(version.revision) ||
    version.revision < 0
  )
    throw new Error('Invalid resident snapshot identity');
  const snapshot = JSON.stringify([input.id, version.generation, version.revision]);
  const size = datasetBudget(input, snapshot);
  const scope = runtime.createScope('compute-resident');

  let closed = false;
  try {
    const session = scope.session(pool);
    session.resources.acquire({ kind: 'resident', bytes: size });
    const pages = datasetPages(input, snapshot, size, signal);
    const packedBytes = pages.reduce((total, page) => total + page.byteLength, 0);
    const control = 4096 + 6 * snapshot.length;
    const dispatch = async <T>(
      operation: Operation,
      signal: AbortSignal | undefined,
      consume: (reply: ResidentResponse) => T,
    ) => {
      if (closed || session.state === 'lost' || session.state === 'closed')
        throw new Error('Expired worker generation');
      const generation = operation.kind === 'load' ? undefined : operation.generation;
      const budget =
        operation.kind === 'project'
          ? projectionBudget(packedBytes, snapshot, operation.selection)
          : {
              inputBytes: operation.kind === 'load' ? size : control,
              scratchBytes: size,
              outputBytes: operation.kind === 'load' ? control : size,
            };
      const task = session.enqueue('datasetSnapshot', {
        signal,
        cancellation: 'terminate',
        executionTimeoutMs: 60000,
        budget,
        prepare: () => {
          const { kind } = operation;
          if (operation.kind === 'load') {
            const { pages } = operation;
            return {
              payload: { kind, snapshot, pages },
              transfer: pages.map((page) => page.buffer),
            };
          }
          if (operation.kind === 'project') {
            const { layerId, columns } = operation.selection;
            const ids = encodePage(operation.selection.ids);
            return {
              payload: { kind, snapshot, generation, layerId, columns, ids },
              transfer: [ids.buffer],
            };
          }
          return { payload: { kind, snapshot, generation } };
        },
      }) as TaskHandle<ResidentResponse>;
      try {
        return await taskValue(task, (reply) => {
          signal?.throwIfAborted();
          if (
            closed ||
            reply.snapshot !== snapshot ||
            !reply.generation ||
            (generation && reply.generation !== generation)
          )
            throw new Error('Stale worker response');
          if (!Array.isArray(reply.pages)) throw new Error('Missing resident pages');
          return consume(reply);
        });
      } finally {
        await task.settled;
      }
    };
    const generation = await dispatch({ kind: 'load', pages }, signal, (reply) => reply.generation);
    return {
      generation,
      snapshot,
      async fields(request: FieldProjection, signal?: AbortSignal) {
        signal?.throwIfAborted();
        const selection = {
          layerId: request.layerId,
          ids: [...request.ids],
          columns: [...request.columns],
        };
        type Batch = ReturnType<typeof projectFields> extends Generator<infer T> ? T : never;
        return dispatch({ kind: 'project', generation, selection }, signal, ({ pages }) =>
          Array.from(pageFrames(pages), (page) => {
            const batch = decodePage(page) as Batch;
            if (
              batch.snapshot !== snapshot ||
              batch.layerId !== selection.layerId ||
              batch.kind !== 'attributes' ||
              !Array.isArray(batch.ids) ||
              !Array.isArray(batch.rows) ||
              batch.ids.length !== batch.rows.length
            )
              throw new Error('Unknown resident attribute projection');
            return batch;
          }),
        );
      },
      async read(signal?: AbortSignal) {
        return dispatch({ kind: 'read', generation }, signal, ({ pages }) =>
          readDatasetPages(pages, snapshot),
        );
      },
      async dispose() {
        closed = true;
        await scope.dispose();
      },
    };
  } catch (error) {
    await scope.dispose();
    throw error;
  }
}
