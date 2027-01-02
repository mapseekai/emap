import type { FeatureId } from '../data/dataset';
import type { SourceLayerRef } from '../data/references';
import type { CommitOutcome, CommitResult } from '../edit/changes';
import type { CRS } from '../geo/crs/crs';
import type { OperationInputRef } from './contract';

export interface PublishedLayer {
  readonly kind: 'published';
  readonly layer: SourceLayerRef;
  readonly receipt: CommitResult;
}

export interface GeometryInput<Options = Readonly<Record<string, unknown>>> {
  readonly input: OperationInputRef;
  readonly options: Options;
}

export type MaskOptions =
  | { readonly bbox: readonly [number, number, number, number]; readonly mask?: never }
  | { readonly mask: SourceLayerRef; readonly bbox?: never };

export type SimplifyOptions = (
  | { readonly percentage: number; readonly interval?: never; readonly resolution?: never }
  | { readonly interval: number; readonly percentage?: never; readonly resolution?: never }
  | { readonly resolution: string; readonly percentage?: never; readonly interval?: never }
) & { readonly method?: 'dp' | 'weighted' | 'visvalingam'; readonly keepShapes?: boolean };

export interface RangeInput {
  readonly layer: SourceLayerRef;
  readonly bounds: readonly [number, number, number, number];
  readonly backend?: string;
  readonly location?: 'main' | 'worker';
}
export interface BufferSummaryInput {
  readonly layer: SourceLayerRef;
  readonly mask: SourceLayerRef;
  readonly field: string;
  readonly minimum: number;
  readonly distance: number;
  readonly backend?: string;
}

export interface RegroupInput {
  readonly sources: readonly string[];
  readonly target: 'new' | { readonly source: string };
  readonly crs?: CRS;
}
export interface MergeInput {
  readonly layers: readonly SourceLayerRef[];
  readonly name?: string;
}
export interface ProjectionInput {
  readonly input: OperationInputRef;
  readonly crs: string | CRS;
}

/** Spatial operation with a typed options block and the standard publication result. */
export interface GeometryCall<Options> {
  input: GeometryInput<Options>;
  output: PublishedLayer;
}
type NoOptions = Readonly<Record<string, never>>;

/** Types for calls with the operation's default output mode. */
export interface AnalysisOperations {
  'geometry.buffer': GeometryCall<{
    readonly distance: number;
    readonly units: 'meters' | 'dataset';
  }>;
  'geometry.clip': GeometryCall<MaskOptions>;
  'geometry.erase': GeometryCall<MaskOptions>;
  'geometry.mosaic': GeometryCall<{
    readonly mask?: SourceLayerRef;
    readonly noSnap?: boolean;
    readonly snapInterval?: number;
  }>;
  'geometry.union': GeometryCall<{ readonly mask: SourceLayerRef }>;
  'geometry.simplify': GeometryCall<SimplifyOptions>;
  'geometry.dissolve': GeometryCall<{ readonly field?: string; readonly multipart?: boolean }>;
  /** Remove isolated rings by projected square units or vertex count, optionally dropping empty rows. */
  'geometry.filter-islands': GeometryCall<
    (
      | { readonly minArea: number; readonly minVertices?: never }
      | { readonly minVertices: number; readonly minArea?: never }
    ) & { readonly removeEmpty?: boolean }
  >;
  /** The threshold is in projected square units. Weighting penalizes long narrow rings. */
  'geometry.filter-slivers': GeometryCall<{
    readonly minArea: number;
    readonly weighted?: boolean;
    readonly removeEmpty?: boolean;
  }>;
  /** Retain matching parts using [xmin,ymin,xmax,ymax] in source coordinates. */
  'geometry.filter-bounds': GeometryCall<{
    readonly bbox: readonly [number, number, number, number];
  }>;
  /** Rotate clockwise in degrees and scale about the supplied anchor or selection center, then translate in source XY. */
  'geometry.affine': GeometryCall<
    (
      | { readonly shift: readonly [number, number] }
      | { readonly rotate: number }
      | { readonly scale: number }
    ) & {
      readonly shift?: readonly [number, number];
      readonly rotate?: number;
      readonly scale?: number;
      readonly anchor?: readonly [number, number];
    }
  >;
  /** Split lines by polygon membership and join literal mask columns. Each source line may yield multipart groups. */
  'geometry.divide': GeometryCall<{
    readonly mask: SourceLayerRef;
    readonly fields?: readonly string[];
    readonly force?: boolean;
  }>;
  /** Publish one multipoint containing segment crossings. Tolerance uses native coordinates. */
  'geometry.intersections': GeometryCall<{ readonly tolerance?: number }>;
  'geometry.clean': GeometryCall<NoOptions>;
  'geometry.explode': GeometryCall<NoOptions>;
  'geometry.lines': GeometryCall<NoOptions>;
  'geometry.innerlines': GeometryCall<NoOptions>;
  'geometry.points': GeometryCall<{
    readonly mode?: 'vertices' | 'endpoints' | 'centroid' | 'inner' | 'midpoints';
  }>;
  'geometry.polygons': GeometryCall<NoOptions>;
  'geometry.snap': GeometryCall<{ readonly interval: number }>;
  'geometry.reproject': { input: ProjectionInput; output: PublishedLayer };
  'sources.declareCRS': { input: { sourceId: string; crs: string | CRS }; output: CommitOutcome };
  'sources.regroup': { input: RegroupInput; output: CommitOutcome };
  'layers.merge': { input: MergeInput; output: PublishedLayer };
  'features.range': { input: RangeInput; output: readonly FeatureId[] };
  'analysis.buffer-summary': { input: BufferSummaryInput; output: PublishedLayer };
}
