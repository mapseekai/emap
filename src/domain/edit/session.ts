import type {
  FeatureRef,
  PointVertexRef,
  SnapshotRef,
  SourceLayerRef,
  VertexRef,
} from '../data/references';
import type { CRS } from '../geo/crs/crs';
import type { XY } from '../data/dataset';
import type { AdvancedEdit } from './advanced';
import type { CommitOutcome } from './changes';

export interface EditableVertex {
  readonly feature: FeatureRef;
  readonly vertex: VertexRef | PointVertexRef;
  readonly snapshot: SnapshotRef;
  /** Display units of the pick and all subsequent preview coordinates. */
  readonly displayCrs: CRS;
  readonly coordinate: XY;
}
/** Snaps against displayed, readable native layers. Supply a CSS pixel radius and opt out of either target kind. */
export interface SnapOptions {
  readonly pixels: number;
  readonly vertices?: boolean;
  readonly segments?: boolean;
  readonly layer?: SourceLayerRef;
}

/** A coordinate in the map's current display CRS. Only a committed edit changes topology. */
export interface SnapResult {
  readonly coordinate: XY;
  readonly kind: 'vertex' | 'segment';
}

export interface EditingService {
  /** Undefined disables snapping. */
  setSnapping(options: SnapOptions | undefined): void;
  snap(pixel: XY): SnapResult | undefined;
  /** Keep other owners unchanged during a drag. Shared movement is the default. */
  setDetached(enabled: boolean): void;
  readonly previewing: boolean;
  setTarget(
    target: SourceLayerRef | undefined,
    properties?: Readonly<Record<string, unknown>>,
  ): void;
  getTarget(): SourceLayerRef | undefined;
  nearestVertex(pixel: XY, tolerance?: number): EditableVertex | undefined;
  beginVertex(vertex: EditableVertex, options?: { readonly detach?: boolean }): Promise<void>;
  preview(coordinate: XY): void;
  finish(): Promise<CommitOutcome>;
  cancel(): void;
  advanced(input: AdvancedEdit): Promise<CommitOutcome>;
  deleteSelected(): Promise<CommitOutcome>;
}
