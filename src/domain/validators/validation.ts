import type { XY } from '../data/dataset';
import type { FeatureObservation } from '../data/queries';
import type { FeatureRef, SourceLayerRef, SnapshotRef } from '../data/references';
import type { CommitResult } from '../edit/changes';

export interface ValidationIssue {
  readonly severity: 'warning' | 'error';
  readonly message: string;
  readonly feature?: FeatureRef;
}

export interface ValidationReport {
  readonly ok: boolean;
  readonly issues: readonly ValidationIssue[];
}

/** Detached rows in storage coordinates, including stable feature IDs and optional attributes. */
export interface ValidationLayer extends SourceLayerRef {
  readonly name: string;
  readonly snapshot: SnapshotRef;
  readonly rows: readonly FeatureObservation[];
}

/** Missing layers on a side describe creation or removal. Only affected visible layers are included. */
export interface ValidationBatch {
  readonly origin: CommitResult['origin'];
  readonly before: readonly ValidationLayer[];
  readonly after: readonly ValidationLayer[];
  /** Evaluate proposed paths in the same storage coordinates, only during this check. */
  checkGeometry(layer: SourceLayerRef, options?: CheckGeometryOptions): GeometryCheckReport;
}

/** Synchronous workspace policy, called once before an atomic proposal can publish. */
export interface ValidationCheck {
  readonly name: string;
  run(batch: ValidationBatch): ValidationReport;
}

export interface CheckGeometryOptions {
  /** Ignore intersections this close to a shared endpoint, in storage units. */
  readonly tolerance?: number;
  readonly snapshot?: SnapshotRef;
}

export interface GeometryCheckReport extends ValidationReport {
  readonly snapshot: SnapshotRef;
  readonly intersections: readonly XY[];
  readonly intersectionCount: number;
}

/** The workspace owner may register a policy. All readers may inspect their own visible layers. */
export interface ValidationService {
  inspect(layer: SourceLayerRef): ValidationLayer;
  checkGeometry(layer: SourceLayerRef, options?: CheckGeometryOptions): GeometryCheckReport;
  register(check: ValidationCheck): () => void;
}
