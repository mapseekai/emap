import type { AccessAction } from '../../domain/source/access';
import type {
  OperationDefinition,
  OperationDescriptor,
  OperationPlan,
  OperationRequest,
  OperationResources,
  RegisteredOperations,
  OperationTask,
  OutputPolicy,
  RunOptions,
  TaskState,
} from '../../domain/operations/contract';
import { EmapError } from '../../shared/emap-error';
import { createAbortScope } from '../../shared/abort-scope';
import { awaitWithSignal } from '../../shared/await-with-signal';
import { ResourceScheduler } from '../workspace/resource-scheduler';

type MaybePromise<T> = T | Promise<T>;
/** Shared admission for operations and imports that target the same resources. */
export interface OperationScheduler {
  run<T>(
    resources: Pick<OperationPlan, 'reads' | 'writes' | 'bytes'> & { readonly limit?: number },
    signal: AbortSignal,
    work: () => Promise<T>,
  ): Promise<T>;
}
export interface RegistryOptions<C> {
  visible?(context: C, id: string): boolean;
  authorize?(context: C, plan: OperationPlan, signal: AbortSignal): MaybePromise<boolean>;
  fresh?(context: C, plan: OperationPlan): MaybePromise<boolean>;
  memoryBytes?: number;
  scheduler?: OperationScheduler;
  claimMemory?(bytes: number): () => void;
}

type Entry<C> = OperationDefinition<C, unknown, unknown, AbortSignal> & {
  readonly descriptor: OperationDescriptor;
  readonly lifetime: AbortController;
};
function unique(keys: readonly string[] = []) {
  if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string' || !key.length))
    throw new EmapError('INVALID_INPUT', 'Invalid physical resource key');
  return [...new Set<string>(keys)].sort();
}

function resolvePlan(
  descriptor: OperationDescriptor,
  output: OutputPolicy,
  resources: OperationResources,
  budget: number,
): OperationPlan {
  const effects = new Set<AccessAction>(descriptor.effects ?? ['read']);
  if (!output || typeof output !== 'object')
    throw new EmapError('INVALID_INPUT', 'Missing output policy');
  if (resources.targetKind === 'raster' && ['replace', 'append', 'update'].includes(output.mode))
    throw new EmapError('READ_ONLY_DATASET', 'Raster targets are read-only');
  const writes = unique(resources.writes);
  const owners = new Set(resources.writeSourceIds);
  const sources = new Set([...(resources.sourceIds ?? []), ...owners]);
  const bytes = resources.bytes ?? 0;
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > budget)
    throw new EmapError('RESOURCE_LIMIT', 'Operation exceeds the configured memory budget');
  const claim = (key: string) => {
    if (typeof key !== 'string' || !key.length)
      throw new EmapError('INVALID_INPUT', 'Invalid target key');
    if (!writes.includes(key)) writes.push(key);
  };
  switch (output.mode) {
    case 'return':
    case 'preview':
      break;
    case 'create': {
      effects.add('manage');
      if (output.name) claim('source-name:' + output.name);
      break;
    }
    case 'append':
    case 'replace':
    case 'update': {
      const { sourceId, dataLayerId } = output.target ?? {};
      if (!sourceId || !dataLayerId || !resources.targetResource)
        throw new EmapError(
          'TARGET_OUT_OF_SCOPE',
          'The output requires a resolved physical target',
        );
      sources.add(sourceId);
      owners.add(sourceId);
      effects.add('edit');
      claim(resources.targetResource);
      break;
    }
    case 'export': {
      if (!output.resource || !resources.targetResource)
        throw new EmapError('INVALID_INPUT', 'An export requires a resolved destination');
      effects.add('export');
      claim(resources.targetResource);
      break;
    }
    default:
      throw new EmapError('INVALID_INPUT', 'Unsupported output policy');
  }
  if (
    writes.length &&
    !effects.has('manage') &&
    !effects.has('export') &&
    !effects.has('writeback')
  )
    effects.add('edit');
  if (resources.targetKind === 'raster' && (effects.has('edit') || effects.has('writeback')))
    throw new EmapError('READ_ONLY_DATASET', 'Raster targets are read-only');
  return {
    ...resources,
    id: descriptor.id,
    version: descriptor.version,
    bytes,
    output,
    effects: [...effects],
    sourceIds: unique([...sources]),
    writeSourceIds: unique([...owners]),
    writes: writes.sort(),
    reads: unique([
      ...(resources.reads ?? []),
      ...(resources.snapshots ?? []).map((snapshot) => 'dataset:' + snapshot.datasetId),
    ]).filter((key) => !writes.includes(key)),
  };
}

function failure(error: unknown, signal?: AbortSignal): EmapError {
  if (signal?.aborted || (error instanceof Error && error.name === 'AbortError'))
    return new EmapError('CANCELLED', 'Operation cancelled');
  if (error instanceof EmapError) return error;
  return new EmapError('INVALID_INPUT', error instanceof Error ? error.message : 'Invalid request');
}

let serial = 0;
/** Workspace-owned definitions and scheduler. Only bound calls cross the public boundary. */
export class OperationRegistry<C> {
  private readonly definitions = new Map<string, Map<number, Entry<C>>>();
  private readonly scheduler: OperationScheduler;
  private readonly limit: number;
  constructor(private readonly options: RegistryOptions<C> = {}) {
    this.limit = options.memoryBytes ?? 512 * 1024 ** 2;
    if (!Number.isSafeInteger(this.limit) || this.limit <= 0)
      throw new RangeError('Invalid operation memory budget');
    this.scheduler = options.scheduler ?? new ResourceScheduler(this.limit);
  }

  /** A provider owns each ID it contributes, including every version in this group. */
  registerMany(definitions: readonly OperationDefinition<C, unknown, unknown, AbortSignal>[]) {
    for (const { id } of definitions) {
      if (this.definitions.has(id))
        throw new EmapError('RESOURCE_IN_USE', 'Duplicate operation ' + id);
    }
    const handles: Array<() => void> = [];
    const remove = () => {
      for (const unregister of handles) unregister();
    };
    try {
      for (const item of definitions) handles.push(this.register(item));
    } catch (error) {
      remove();
      throw error;
    }
    return remove;
  }

  register<I, O>(definition: OperationDefinition<C, I, O, AbortSignal>) {
    const { id, version, title, schema, defaultOutput, effects } = definition;
    if (typeof id !== 'string' || !id.trim() || !Number.isSafeInteger(version) || version < 1)
      throw new EmapError('INVALID_INPUT', 'Expected a stable operation ID and positive version');
    const byVersion = this.definitions.get(id) ?? new Map<number, Entry<C>>();
    if (byVersion.has(version))
      throw new EmapError('RESOURCE_IN_USE', 'Duplicate operation ' + id + '@' + version);
    const descriptor = structuredClone({ id, version, title, schema, defaultOutput, effects });
    const lifetime = new AbortController();
    const entry: Entry<C> = { ...definition, descriptor, lifetime };
    byVersion.set(version, entry);
    this.definitions.set(id, byVersion);
    return () => {
      if (byVersion.get(version) !== entry) return;
      byVersion.delete(version);
      if (!byVersion.size) this.definitions.delete(id);
      lifetime.abort();
    };
  }

  bind<TMap = Record<never, never>>(
    context: C,
    lifetime?: AbortSignal | (() => AbortSignal),
  ): RegisteredOperations<TMap> {
    const current = () => (typeof lifetime === 'function' ? lifetime() : lifetime);
    const lookup = (id: string, version?: number) => {
      if (current()?.aborted) throw new EmapError('SERVICE_DISPOSED', 'Operation service disposed');
      if (this.options.visible && !this.options.visible(context, id)) return;
      const versions = this.definitions.get(id);
      if (!versions) return;
      return versions.get(version ?? Math.max(...versions.keys()));
    };
    const list = () =>
      [...this.definitions.keys()].flatMap((id) => {
        const entry = lookup(id);
        return entry ? [structuredClone(entry.descriptor)] : [];
      });
    const validateAccess = async (plan: OperationPlan, signal: AbortSignal) => {
      signal.throwIfAborted();
      if (this.options.authorize && !(await this.options.authorize(context, plan, signal)))
        throw new EmapError('ACCESS_DENIED', 'Operation denied');
      signal.throwIfAborted();
      if (this.options.fresh && !(await this.options.fresh(context, plan)))
        throw new EmapError('VERSION_CONFLICT', 'Operation targets changed');
      signal.throwIfAborted();
    };
    const verify = (plan: OperationPlan, signal: AbortSignal) =>
      awaitWithSignal(validateAccess(plan, signal), signal);
    const prepare = async (
      request: OperationRequest,
      signal: AbortSignal,
      approve?: RunOptions['approve'],
    ) => {
      signal.throwIfAborted();
      const entry = lookup(request.id, request.version);
      if (!entry)
        throw new EmapError(
          lookup(request.id) ? 'UNSUPPORTED_VERSION' : 'CAPABILITY_UNAVAILABLE',
          'Unavailable operation ' + request.id,
        );
      const { input, output } = structuredClone({
        input: request.input,
        output: request.output ?? { mode: entry.descriptor.defaultOutput ?? 'return' },
      });
      const preparing = createAbortScope([signal, entry.lifetime.signal]);
      try {
        const normalized = entry.validate(input, context);
        const resources = await awaitWithSignal(
          Promise.resolve(entry.plan(normalized, context, output)),
          preparing.signal,
        );
        const plan = resolvePlan(entry.descriptor, output, resources, this.limit);
        await verify(plan, preparing.signal);
        if (approve) {
          const allowed = await awaitWithSignal(
            Promise.resolve(approve(structuredClone(plan), preparing.signal)),
            preparing.signal,
          );
          if (!allowed) throw new EmapError('ACCESS_DENIED', 'The host declined this operation');
        }
        preparing.signal.throwIfAborted();
        return { entry, plan, normalized };
      } finally {
        preparing.dispose();
      }
    };
    const plan = async (request: OperationRequest, options?: RunOptions) => {
      const scope = createAbortScope([current(), options?.signal]);
      try {
        return structuredClone((await prepare(request, scope.signal, options?.approve)).plan);
      } catch (error) {
        throw failure(error, scope.signal);
      } finally {
        scope.dispose();
      }
    };
    const submit = (request: OperationRequest, options?: RunOptions): OperationTask => {
      const id = 'run-' + ++serial;
      let state: TaskState = 'planning';
      let receipt: unknown;
      let committed = false;
      const cancel = new AbortController();
      const scope = createAbortScope([cancel.signal, current(), options?.signal]);
      let unregister: AbortSignal | undefined;
      // A retired provider can ignore its signal. Settle its public task while the scheduler
      // still holds the actual reservation and drains any late result through release().
      const retired = Promise.withResolvers<never>();
      const unload = () => {
        cancel.abort();
        if (state === 'running') retired.reject(scope.signal.reason);
      };
      const start = async () => {
        const { entry, plan, normalized } = await prepare(request, scope.signal, options?.approve);
        unregister = entry.lifetime.signal;
        unregister.addEventListener('abort', unload, { once: true });
        if (unregister.aborted) unload();
        state = 'queued';
        const writes = new Set(plan.writes);
        for (const id of plan.writeSourceIds ?? []) writes.add('source:' + id);
        for (const { datasetId } of plan.snapshots ?? [])
          if (writes.has(datasetId)) writes.add('dataset:' + datasetId);
        const reservation = {
          reads: plan.reads,
          writes: [...writes],
          bytes: plan.bytes,
          limit: this.limit,
        };
        return this.scheduler.run(reservation, scope.signal, async () => {
          await verify(plan, scope.signal);
          const release = this.options.claimMemory?.(plan.bytes);
          try {
            state = 'running';
            const output = await entry.run(context, normalized, scope.signal, {
              runId: id,
              plan,
              async commit(publish) {
                if (state !== 'running')
                  throw new EmapError('COMMIT_FAILED', 'Only one publish is allowed');
                state = 'committing';
                await verify(plan, scope.signal);
                const value = await publish();
                receipt = value;
                committed = true;
                return value;
              },
            });
            if (!committed) {
              try {
                await verify(plan, scope.signal);
              } catch (error) {
                await entry.release?.(output);
                throw error;
              }
            }
            return output;
          } finally {
            release?.();
          }
        });
      };
      const result = Promise.race([start(), retired.promise])
        .then(
          (value) => {
            state = 'completed';
            return value;
          },
          (error) => {
            if (committed) {
              state = 'completed';
              return receipt;
            }
            // A lost commit response still needs its reconciliation key when the caller cancels.
            const report =
              state === 'committing' && error instanceof EmapError && error.code === 'COMMIT_FAILED'
                ? error
                : failure(error, scope.signal);
            state =
              report.code === 'CANCELLED'
                ? 'cancelled'
                : report.code === 'VERSION_CONFLICT' || report.code === 'WRITE_CONFLICT'
                  ? 'conflict'
                  : 'failed';
            throw new EmapError(report.code, report.message, {
              ...report.details,
              runId: id,
              operation: request.id,
            });
          },
        )
        .finally(() => {
          unregister?.removeEventListener('abort', unload);
          scope.dispose();
        });
      return {
        id,
        get state() {
          return state;
        },
        get receipt() {
          return receipt;
        },
        result,
        cancel() {
          if (!committed) cancel.abort();
        },
      };
    };
    const execute = (request: OperationRequest, options?: RunOptions) =>
      submit(request, options).result;
    function run<K extends keyof TMap & string>(
      id: K,
      input: TMap[K] extends { input: infer I } ? I : never,
      options?: RunOptions,
    ): Promise<TMap[K] extends { output: infer O } ? O : never>;
    function run(id: string, input: unknown, options?: RunOptions) {
      return execute({ id, input }, options);
    }
    return {
      get: (id, version) => structuredClone(lookup(id, version)?.descriptor),
      list,
      search: (text) =>
        list().filter((d) =>
          (d.id + ' ' + (d.title ?? '')).toLowerCase().includes(text.toLowerCase()),
        ),
      plan,
      submit,
      execute,
      async check(request, options) {
        try {
          return { available: true, plan: await plan(request, options) };
        } catch (error) {
          return { available: false, error: failure(error).toJSON() };
        }
      },
      run,
      runDynamic: (id, input, options) => execute({ id, input }, options),
    };
  }
}
