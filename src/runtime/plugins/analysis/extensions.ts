import { defineComponent, type Context, type Component } from 'cordis';
import type {
  Execution,
  OperationDefinition,
  OperationDescriptor,
  OperationResources,
  OutputPolicy,
} from '../../../domain/operations/contract';
import type { OperationRegistry } from '../../../engine/operations/registry';
import { EmapError } from '../../../shared/emap-error';
import type { OperationMap } from '../../contracts';

export type OperationKey = keyof OperationMap & string;
export type OperationInput<K extends OperationKey> = OperationMap[K] extends { input: infer I }
  ? I
  : never;
export type OperationOutput<K extends OperationKey> = OperationMap[K] extends { output: infer O }
  ? O
  : never;

/** Add an ID to OperationMap in /contracts before authoring a workspace operation.
 * The host owns authorization and the queue. The definition sees only the declared values. */
export interface WorkspaceOperation<K extends OperationKey> extends OperationDescriptor {
  readonly id: K;
  validate(input: unknown): OperationInput<K>;
  plan(
    input: OperationInput<K>,
    output: OutputPolicy,
  ): OperationResources | Promise<OperationResources>;
  run(
    input: OperationInput<K>,
    signal: AbortSignal,
    execution: Execution,
  ): OperationOutput<K> | Promise<OperationOutput<K>>;
  release?(output: OperationOutput<K>): void | Promise<void>;
}

export type OperationContribution = { [K in OperationKey]: WorkspaceOperation<K> }[OperationKey];

declare module 'cordis' {
  interface Context {
    /** @internal Workspace installation only. */
    workspaceOperationRegistrar: {
      registerMany(operations: readonly OperationContribution[]): () => void;
    };
  }
}

function definition<C>(
  operation: WorkspaceOperation<OperationKey>,
): OperationDefinition<
  C,
  OperationInput<OperationKey>,
  OperationOutput<OperationKey>,
  AbortSignal
> {
  const { id, version, title, schema, defaultOutput, effects } = operation;
  const validate = operation.validate.bind(operation);
  const plan = operation.plan.bind(operation);
  const run = operation.run.bind(operation);
  const release = operation.release?.bind(operation);
  return {
    id,
    version,
    title,
    schema,
    defaultOutput,
    effects: effects?.length ? effects : ['read'],
    validate: (input) => validate(input),
    async plan(input, _context, output) {
      return structuredClone(await plan(input, structuredClone(output)));
    },
    run(_context, input, signal, execution) {
      return run(input, signal, {
        runId: execution.runId,
        plan: structuredClone(execution.plan),
        commit: execution.commit.bind(execution),
      });
    },
    release,
  };
}

export function provideContributions<C>(ctx: Context, registry: OperationRegistry<C>) {
  ctx.provide('workspaceOperationRegistrar', {
    registerMany(operations) {
      if (!operations.length)
        throw new EmapError('INVALID_INPUT', 'Expected at least one operation');
      return registry.registerMany(operations.map((operation) => definition<C>(operation)));
    },
  });
}

/** Installs one workspace-local group. Unloading the plugin revokes just this installation. */
export function createOperationsPlugin(
  ...operations: readonly [OperationContribution, ...OperationContribution[]]
): Component.Object {
  return defineComponent({
    name: 'workspace.operation-contribution',
    inject: ['workspaceOperationRegistrar'],
    apply(ctx) {
      ctx.effect(() => ctx.workspaceOperationRegistrar.registerMany(operations));
    },
  });
}
