import type { CancellationSignal } from '../../shared/cancellation-signal';
import type { FeatureId, FieldSchema, XY } from '../data/dataset';
import type { FeatureObservation } from '../data/queries';
import type {
  DatasetRef,
  FeatureRef,
  NodeRef,
  PointVertexRef,
  SnapshotRef,
  SourceLayerRef,
  VertexRef,
} from '../data/references';
import type { CRS } from '../geo/crs/crs';
import type { AssetRef } from '../snapshots/workspace';
import type { AdvancedEdit } from './advanced';

/** Proposed content only. Authority, affected owners and prior values are computed by the workspace. */
export type Change =
  | {
      readonly type: 'attribute.update';
      readonly target: FeatureRef;
      readonly set: Readonly<Record<string, unknown>>;
      readonly unset?: readonly string[];
    }
  | {
      readonly type: 'attribute.column';
      readonly target: SourceLayerRef;
      readonly field: string;
      readonly ids: readonly FeatureId[];
      readonly values: readonly unknown[];
      readonly nulls?: Uint8Array;
    }
  | { readonly type: 'layer.delete'; readonly target: SourceLayerRef }
  | { readonly type: 'layer.rename'; readonly target: SourceLayerRef; readonly name: string }
  | { readonly type: 'field.add'; readonly target: SourceLayerRef; readonly field: FieldSchema }
  | { readonly type: 'field.remove'; readonly target: SourceLayerRef; readonly name: string }
  | {
      readonly type: 'field.rename';
      readonly target: SourceLayerRef;
      /** Simultaneous mapping of original names to final names. Swaps keep the original column positions. */
      readonly fields: Readonly<Record<string, string>>;
    }
  | { readonly type: 'feature.delete'; readonly target: FeatureRef }
  | {
      readonly type: 'feature.insert';
      readonly target: SourceLayerRef;
      readonly geometry: object | null;
      readonly properties?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: 'feature.replace';
      readonly target: FeatureRef;
      readonly geometry: object | null;
    }
  | {
      readonly type: 'feature.reorder';
      readonly target: SourceLayerRef;
      readonly ids: readonly FeatureId[];
    }
  | {
      readonly type: 'feature.translate';
      readonly target: SourceLayerRef;
      readonly ids: readonly FeatureId[];
      readonly delta: XY;
    }
  | {
      /** Clockwise degrees about a fixed anchor in native layer coordinates. */
      readonly type: 'feature.rotate';
      readonly target: SourceLayerRef;
      readonly ids: readonly FeatureId[];
      readonly anchor: XY;
      readonly degrees: number;
    }
  | {
      /** Positive uniform scale about a fixed anchor in native layer coordinates. */
      readonly type: 'feature.scale';
      readonly target: SourceLayerRef;
      readonly ids: readonly FeatureId[];
      readonly anchor: XY;
      readonly factor: number;
    }
  | {
      readonly type: 'vertex.move';
      readonly target: VertexRef | PointVertexRef;
      readonly coordinate: XY;
    }
  | { readonly type: 'node.move'; readonly target: NodeRef; readonly coordinate: XY }
  | { readonly type: 'vertex.insert'; readonly target: VertexRef; readonly coordinate: XY }
  | { readonly type: 'vertex.delete'; readonly target: VertexRef }
  | { readonly type: 'dataset.replace'; readonly target: DatasetRef; readonly asset: AssetRef };

export interface ChangeSet {
  readonly base: readonly SnapshotRef[];
  /** Batch vertex insertions and deletions at original forward offsets. Insertions follow their anchors. */
  readonly changes: readonly Change[];
}

export interface SpatialExtent {
  readonly generation: string;
  readonly crs: CRS;
  readonly bounds: readonly [number, number, number, number];
}
export interface DatasetImpact {
  readonly datasetId: string;
  readonly before?: SpatialExtent;
  readonly after?: SpatialExtent;
  readonly fullRefresh?: boolean;
}
export type ChangeKind = 'geometry' | 'topology' | 'rows' | 'attributes' | 'schema' | 'metadata';
export interface ChangeImpact {
  readonly sourceIds: readonly string[];
  readonly dataLayerIds: readonly string[];
  readonly features: readonly FeatureRef[] | 'all-in-affected-layers';
  readonly changed: readonly ChangeKind[];
  readonly datasets: readonly DatasetImpact[];
}
export interface CommitResult {
  readonly commitId: string;
  readonly transactionId?: string;
  readonly runId?: string;
  readonly origin: 'local' | 'undo' | 'redo' | 'remote' | 'restore' | 'system';
  readonly before: readonly SnapshotRef[];
  readonly after: readonly SnapshotRef[];
  readonly impact: ChangeImpact;
}
export type CommitOutcome =
  | { readonly changed: false }
  | { readonly changed: true; readonly result: CommitResult };

/** A bounded view of a single feature. Release when the consumer finishes reading. */
export interface FeatureChangeLease {
  read(options?: { readonly geometry?: boolean }): {
    readonly before?: Pick<FeatureObservation, 'properties' | 'geometry'>;
    readonly after?: Pick<FeatureObservation, 'properties' | 'geometry'>;
  };
  release(): void;
}

export interface HistorySummary {
  readonly commitId: string;
  readonly sourceIds: readonly string[];
  readonly changed: readonly ChangeKind[];
}

export interface HistoryService {
  /** Returns the current action only if all of its targets are authorized. */
  peek(direction: 'undo' | 'redo'): Promise<HistorySummary | undefined>;
  canUndo(): boolean;
  canRedo(): boolean;
  undoAsync(): Promise<boolean>;
  redoAsync(): Promise<boolean>;
  clear(): Promise<void>;
}

export interface Transaction {
  readonly id: string;
  stage(change: Change): Promise<void>;
  getProperties(ref: FeatureRef): Readonly<Record<string, unknown>>;
  commit(): Promise<CommitOutcome>;
  rollback(): void;
}
/** Void or successful work can commit. A failed result rolls the transaction back. */
export type TransactionResult =
  | void
  | { readonly ok: true }
  | { readonly ok: false; readonly error: unknown };

export interface MutationService {
  advanced(input: AdvancedEdit, signal?: CancellationSignal): Promise<CommitOutcome>;
  snapshot(ref: SourceLayerRef): SnapshotRef;
  apply(changeSet: ChangeSet): Promise<CommitOutcome>;
  begin(): Transaction;
  /** Returning a failed operation rolls back every staged write and rejects with its error. */
  transaction(
    work: (tx: Transaction) => TransactionResult | Promise<TransactionResult>,
  ): Promise<CommitOutcome>;
}

export interface AttributeService {
  get(ref: FeatureRef): Readonly<Record<string, unknown>>;
  update(
    ref: FeatureRef,
    set: Readonly<Record<string, unknown>>,
    unset?: readonly string[],
  ): Promise<CommitOutcome>;
  fields(layer: SourceLayerRef): readonly FieldSchema[];
}
