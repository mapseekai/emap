import type { Geometry } from 'geojson';
import type { FeatureId, FieldSchema, GeometryType, XY } from './dataset';
import type {
  ArcRef,
  FeatureRef,
  NodeRef,
  PointVertexRef,
  ReadOptions,
  SnapshotRef,
  SourceLayerRef,
  VertexRef,
  DataRevision,
  LayerRevision,
} from './references';

/** Storage XY extent in xmin, ymin, xmax, ymax order. */
export type FeatureBounds = readonly [number, number, number, number];

/** Snapshot-bound native layer header, independent of maps, selection and edit services. */
export interface FeatureLayerInfo extends SourceLayerRef, LayerRevision {
  readonly name: string;
  readonly geometryType: GeometryType;
  readonly count: number;
  readonly snapshot: DataRevision;
  readonly fields: readonly FieldSchema[];
}

/** Geometry expansion is opt-in. An empty field list reads only IDs. */
export interface FeatureReadOptions extends ReadOptions {
  readonly snapshot?: SnapshotRef;
  readonly fields?: readonly string[];
  readonly geometry?: boolean;
}

/** Rows are snapshot-local. Stable references survive reordering. */
export interface FeatureObservation {
  readonly feature: FeatureRef;
  readonly row: number;
  readonly snapshot: SnapshotRef;
  readonly properties?: Readonly<Record<string, unknown>>;
  readonly geometry?: Geometry | null;
}

/** Explicit offsets support stateless pagination. */
export interface FeaturePageOptions extends FeatureReadOptions {
  readonly offset?: number;
  readonly limit?: number;
}

/** A detached page with a continuation valid only under the included snapshot. */
export interface FeaturePage<T> {
  readonly snapshot: SnapshotRef;
  readonly offset: number;
  readonly count: number;
  readonly items: readonly T[];
  readonly nextOffset?: number;
}

/** Caller-scoped feature lookup without requiring topology, editing, history or a map. */
export interface FeatureService {
  snapshot(layer: SourceLayerRef): SnapshotRef;
  describe(layer: SourceLayerRef): FeatureLayerInfo;
  ids(layer: SourceLayerRef, options?: FeaturePageOptions): FeaturePage<FeatureId>;
  fromRow(layer: SourceLayerRef, row: number, snapshot: SnapshotRef): FeatureRef;
  get(ref: FeatureRef, options?: FeatureReadOptions): FeatureObservation;
  page(layer: SourceLayerRef, options?: FeaturePageOptions): FeaturePage<FeatureObservation>;
  batches(
    layer: SourceLayerRef,
    options?: FeaturePageOptions,
  ): AsyncIterable<FeaturePage<FeatureObservation>>;
  bounds(ref: FeatureRef, snapshot?: SnapshotRef): FeatureBounds | undefined;
}

export interface FeatureQuery extends FeaturePageOptions {
  /** Closed rectangle in the native CRS of this data layer. */
  readonly bounds: FeatureBounds;
  /** Intersects tests the full geometry, within requires complete containment, bounds includes envelope candidates. */
  readonly relation?: 'intersects' | 'within' | 'bounds';
}

/** Independent of display style, map extent, pixel tolerance and visibility. */
export interface QueryService {
  features(layer: SourceLayerRef, options: FeatureQuery): FeaturePage<FeatureObservation>;
}

export interface IndexOptions {
  /** Precompute shared arc groups as well as the requested feature tree. */
  readonly arcs?: boolean;
  /** Prepare arc ownership and linked endpoints for interactive editing. */
  readonly topology?: boolean;
}

/** Array byte counts for the current dataset. Shared arrays are counted once per report. */
export interface IndexStats {
  readonly featureBytes: number;
  readonly arcBytes: number;
  readonly layoutBytes: number;
  readonly nodeBytes: number;
  readonly usageBytes: number;
  readonly builds: number;
  readonly scans: number;
  readonly queries: number;
}

/** Shared workspace indexes. Aggregate inspection requires visibility of every dataset owner. */
export interface IndexService {
  stats(layer: SourceLayerRef): IndexStats;
  prebuild(layer: SourceLayerRef, options?: IndexOptions): IndexStats;
  /** Releases the current dataset's indexes, leaving the data, history and revision unchanged. Requires manage permission. */
  clear(layer: SourceLayerRef): Promise<void>;
}

/** All addresses are forward, including members reached from a reversed arc. */
export interface VertexInspection {
  readonly coordinate: XY;
  readonly owners: readonly FeatureRef[];
  readonly vertices: readonly (VertexRef | PointVertexRef)[];
  readonly node?: NodeRef;
}

/** Queries full-resolution topology only. No typed array, row lease or edit object is returned. */
export interface TopologyService {
  parts(feature: FeatureRef, snapshot?: SnapshotRef): readonly (readonly ArcRef[])[];
  vertex(arc: ArcRef, offset: number): VertexRef;
  point(feature: FeatureRef, pointIndex: number): PointVertexRef;
  owners(arc: ArcRef): readonly FeatureRef[];
  inspect(target: VertexRef | PointVertexRef | NodeRef): VertexInspection;
  bounds(arc: ArcRef): FeatureBounds;
}
