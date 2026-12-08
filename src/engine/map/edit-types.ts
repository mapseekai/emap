import type { AffineMatrix } from '../../domain/edit/commands/feature-affine';
import type { FeatureRef } from './query-types';

/**
 * Geometry used to split the currently selected path features.
 *
 * @example
 * const cutter: SplitCutter = { type: 'point', coordinates: [121.5, 31.2] };
 */
export type SplitCutter =
  | { type: 'point'; coordinates: [number, number] }
  | { type: 'polyline'; coordinates: Array<[number, number]> };

/**
 * Options for the interactive selected-feature split handler.
 *
 * @example
 * const options: SplitFeatureOptions = { cutterType: 'polyline', snapThreshold: 10 };
 */
export interface SplitFeatureOptions {
  cutterType: 'point' | 'polyline';
  snapThreshold?: number;
}

/** Common options accepted by all selection-drag sessions. */
export interface DragSessionOptions {
  /**
   * When `true` (default), arcs shared between the selection and any
   * unselected feature are duplicated at session start so the unselected
   * neighbour stays put when the selection moves. The duplication is
   * recorded as one extra command alongside the transform on commit, and
   * is reversed on cancel.
   *
   * Set to `false` to keep mapshaper's classic shared-topology behaviour
   * (the boundary moves and unselected features deform along with it).
   */
  splitSharedArcs?: boolean;
}

/**
 * Live "drag" handle for translating the selection without spamming the
 * undo stack. Returned by `Emap.beginTranslateSession`.
 */
export interface FeatureTranslateSession {
  /** Apply an incremental translate; geometry mutates immediately. No history entry. */
  move(dx: number, dy: number): void;
  /**
   * Push ONE cumulative `FeatureTranslateCommand` (or `CompositeCommand`
   * for multi-source selections) to history and close the session. Returns
   * `false` when the cumulative offset is zero (nothing to record).
   */
  commit(): boolean;
  /** Roll geometry back to the pre-session state and close. No history entry. */
  cancel(): void;
  /** Total `(dx, dy)` applied since the session began. */
  getAccumulated(): [number, number];
}

/**
 * Live affine-transform handle (rotate / scale / mixed) returned by
 * `Emap.beginAffineSession`. Same idea as {@link FeatureTranslateSession}:
 * every `applyDelta(matrix)` mutates geometry in place, only `commit()`
 * writes a single history entry built from the cumulative composed matrix.
 */
export interface FeatureAffineSession {
  /**
   * Pivot picked at session start (selection bbox centroid by default).
   * Callers should build their delta matrices around this point so all
   * frames share a single fixed origin — composing rotations/scales then
   * stays equivalent to a single cumulative transform.
   */
  readonly origin: [number, number];
  /** Apply a delta matrix to the current geometry. Composes onto the cumulative. */
  applyDelta(matrix: AffineMatrix): void;
  /**
   * Push ONE cumulative `FeatureAffineCommand` (or `CompositeCommand`)
   * to history and close. Returns `false` when the cumulative is identity
   * (nothing to record). `label` overrides the auto-generated label.
   */
  commit(label?: string): boolean;
  /** Roll geometry back to the pre-session state and close. No history entry. */
  cancel(): void;
  /** Cumulative composed matrix (a · prev) since the session began. */
  getCumulative(): AffineMatrix;
}

/**
 * Cutter options for splitting the current same-source, same-layer selection.
 *
 * @example
 * const options: SplitSelectedOptions = {
 *   cutter: { type: 'point', coordinates: [121.5, 31.2] },
 * };
 */
export interface SplitSelectedOptions {
  cutter: SplitCutter;
}

/**
 * Result of a successful selected-feature split.
 *
 * @example
 * const result: SplitSelectedResult = {
 *   splitTargetCount: 1,
 *   resultFeatures: [{ source: 'main', layer: 'roads', id: 4 }],
 * };
 */
export interface SplitSelectedResult {
  splitTargetCount: number;
  resultFeatures: FeatureRef[];
}

/** Coordinates of the replacement line. Every path feature it contacts is reshaped; no selection is required. */
export interface ReshapeSelectedOptions {
  line: [number, number][];
}

/** Coordinates of the closed interior ring to add. The polygon feature
 * containing the ring receives the hole; no selection is required. */
export interface AddRingOptions {
  ring: [number, number][];
}

/** Point inside the interior ring to remove; no selection is required. */
export interface DeleteRingOptions {
  point: [number, number];
}

/** Point inside the interior ring to fill with a new polygon feature. The
 * ring itself is preserved on the host feature; no selection is required. */
export interface FillRingOptions {
  point: [number, number];
}

/** Coordinates for a new independent path part on the selected feature. */
export interface AddPartOptions {
  coordinates: [number, number][];
}

/** Point on the path part to remove. Removing a feature's last part deletes
 * the whole feature; no selection is required. */
export interface DeletePartOptions {
  point: [number, number];
  tolerance?: number;
}

/** Result of a successful reshape. */
export interface ReshapeSelectedResult {
  reshapedCount: number;
}

/** Open sketch enclosing new faces against existing polygon boundaries. No selection is required. */
export interface AutoCompletePolygonOptions {
  line: [number, number][];
}

export interface AutoCompletePolygonResult {
  createdCount: number;
  features: FeatureRef[];
}

/** Options controlling a same-layer selected-feature merge. */
export interface MergeSelectedOptions {
  /**
   * Selected feature whose complete record supplies every output attribute.
   * Must belong to the current same-source, same-layer selection.
   * When omitted, the first selected feature supplies the attributes.
   */
  attributeSource?: FeatureRef;
}

export type EditVertexShapePart = import('../../shared/types/mapshaper-types').PathPart;

export type EditVertexShape = import('../../shared/types/mapshaper-types').PathShape;

export interface EditVertexArcs {
  getArcIter(arcId: number): {
    x: number;
    y: number;
    hasNext(): boolean;
  };
  getShapeIter?(part: number[]): {
    x: number;
    y: number;
    hasNext(): boolean;
  };
}

export interface EditVertexState {
  shapes: EditVertexShape[];
  arcs: EditVertexArcs;
  hoverVertex: [number, number] | null;
  hoverType?: 'vertex' | 'interpolated' | null;
  hoverVertexRadius?: number;
  hoverVertexColor?: string;
  polygonFill?: string | null;
  geometryType?: string;
  neighborShapes?: EditVertexShape[];
  selectedVertices?: [number, number][];
  band?: { x0: number; y0: number; x1: number; y1: number } | null;
}
