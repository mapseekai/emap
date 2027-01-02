import type { CancellationSignal } from '../../shared/cancellation-signal';
import type { AccessAction } from '../source/access';
import type { FeatureRef, SnapshotRef, SourceLayerRef } from '../data/references';
import type { ErrorReport } from '../../shared/emap-error';

export type OperationInputRef =
  | { readonly type: 'layer'; readonly ref: SourceLayerRef }
  | {
      readonly type: 'features';
      readonly refs: readonly FeatureRef[];
      readonly snapshot: SnapshotRef;
    }
  | { readonly type: 'geometry'; readonly geometry: unknown; readonly crs: string }
  | { readonly type: 'result'; readonly runId: string; readonly port: string };

export type OutputPolicy =
  | { readonly mode: 'return' | 'preview' }
  | { readonly mode: 'create'; readonly name?: string }
  | { readonly mode: 'replace' | 'update' | 'append'; readonly target: SourceLayerRef }
  /** Create a GeoJSON copy at connectionId/resourceId. */
  | { readonly mode: 'export'; readonly resource: string };

export interface OperationRequest {
  readonly id: string;
  readonly version?: number;
  readonly input: unknown;
  readonly output?: OutputPolicy;
}

export interface OperationDescriptor {
  readonly id: string;
  readonly version: number;
  readonly title?: string;
  readonly schema?: Readonly<Record<string, unknown>>;
  readonly effects?: readonly AccessAction[];
  readonly defaultOutput?: 'return' | 'preview' | 'create';
}

/** Resolve aliases before scheduling. Equal physical resources must have equal keys. */
export interface OperationResources {
  readonly reads?: readonly string[];
  readonly writes?: readonly string[];
  readonly sourceIds?: readonly string[];
  /** Physical target owners, including any affected shared-topology neighbors. */
  readonly writeSourceIds?: readonly string[];
  readonly snapshots?: readonly SnapshotRef[];
  readonly backend?: string;
  readonly location?: 'main' | 'worker';
  readonly bytes?: number;
  readonly topology?: 'preserve' | 'rebuild';
  readonly precision?: 'exact' | 'float64';
  readonly targetKind?: 'vector' | 'raster';
  readonly targetResource?: string;
  readonly connectionGeneration?: string;
  readonly conversion?: string;
}

/** Host-resolved resources and the combined effect of the algorithm and output policy. */
export interface OperationPlan extends OperationResources {
  readonly id: string;
  readonly version: number;
  readonly output: OutputPolicy;
  readonly effects: readonly AccessAction[];
  readonly reads: readonly string[];
  readonly writes: readonly string[];
  readonly bytes: number;
}

/** The publish callback owns the atomic, final revision check and returns the commit receipt. */
export interface Execution {
  readonly runId: string;
  readonly plan: OperationPlan;
  commit<T>(publish: () => T | Promise<T>): Promise<T>;
}
export interface OperationDefinition<
  C,
  I,
  O,
  Signal extends CancellationSignal = CancellationSignal,
> extends OperationDescriptor {
  validate(input: unknown, context: C): I;
  plan(
    input: I,
    context: C,
    output: OutputPolicy,
  ): OperationResources | Promise<OperationResources>;
  run(context: C, input: I, signal: Signal, execution: Execution): O | Promise<O>;
  release?(output: O): void | Promise<void>;
}

export type TaskState =
  | 'planning'
  | 'queued'
  | 'running'
  | 'committing'
  | 'completed'
  | 'cancelled'
  | 'conflict'
  | 'failed';
export interface OperationTask {
  readonly id: string;
  readonly state: TaskState;
  readonly result: Promise<unknown>;
  readonly receipt?: unknown;
  cancel(): void;
}
export type OperationCheck =
  | { readonly available: true; readonly plan: OperationPlan }
  | { readonly available: false; readonly error: ErrorReport };
export interface RunOptions {
  readonly signal?: CancellationSignal;
  /** An optional, stricter host gate on the exact plan before it enters the queue. */
  readonly approve?: (
    plan: OperationPlan,
    signal: CancellationSignal,
  ) => boolean | Promise<boolean>;
}

/** Instance-bound consumers can discover and submit but never install or remove definitions. */
export interface OperationService {
  list(): readonly OperationDescriptor[];
  get(id: string, version?: number): OperationDescriptor | undefined;
  search(text: string): readonly OperationDescriptor[];
  check(request: OperationRequest, options?: RunOptions): Promise<OperationCheck>;
  plan(request: OperationRequest, options?: RunOptions): Promise<OperationPlan>;
  submit(request: OperationRequest, options?: RunOptions): OperationTask;
  execute(request: OperationRequest, options?: RunOptions): Promise<unknown>;
}

/** Typed ID overloads and runtime strings share one execution engine. */
export interface RegisteredOperations<TMap> extends OperationService {
  run<K extends keyof TMap & string>(
    id: K,
    input: TMap[K] extends { input: infer I } ? I : never,
    options?: RunOptions,
  ): Promise<TMap[K] extends { output: infer O } ? O : never>;
  runDynamic(id: string, input: unknown, options?: RunOptions): Promise<unknown>;
}
