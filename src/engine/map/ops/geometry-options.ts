import type { ExportFormat } from '../../../domain/source/source';

/**
 * Options for the `Emap.clipLayer` / `Emap.eraseLayer` polygon operations.
 * Both target and mask must reside in the same emap source — cross-source
 * masks require a future explicit merge step.
 */
export interface ClipEraseOptions {
  /** Source ID containing the target layer (and optionally the mask layer). */
  source: string;
  /** Layer name (or id) of the target to be clipped/erased. */
  target: string;
  /**
   * Layer name (or id) of the polygon mask living in the same source.
   * Mutually exclusive with {@link bbox} — supply exactly one.
   */
  mask?: string;
  /**
   * Rectangular clip / erase region as `[xmin, ymin, xmax, ymax]` in
   * source-data coordinates. Convenient when no full mask layer exists
   * (e.g. crop to viewport, drop everything outside a bounding box).
   * Mutually exclusive with {@link mask}.
   */
  bbox?: [number, number, number, number];
  /**
   * Run mapshaper's `cleanup` step after clip / erase to fix sliver
   * polygons / unclosed rings. Recommended when the mask geometry is
   * coarse or the target has overlapping shapes.
   */
  cleanup?: boolean;
  /**
   * Drop sliver polygons produced by the clip / erase. Implies a
   * post-step similar to `filter-slivers`.
   */
  removeSlivers?: boolean;
}

/** Options for `Emap.bufferLayer`. */
export interface BufferOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Layer name (or id) of the layer to buffer. */
  target: string;
  /**
   * Buffer radius. Accepts a positive finite number or a mapshaper expression string
   * evaluated per record. With a known source CRS, unitless values are metres
   * and are converted to projected coordinate units when needed. Without a
   * known CRS, unitless values use the source coordinates.
   */
  radius: number | string;
  /** Buffer cap style. Default is `round`. Mainly affects polyline output. */
  capStyle?: 'flat' | 'round';
  /** Vertices used to approximate a point-buffer circle. Positive integer. */
  vertices?: number;
  /** Segments per quarter-circle in joins and caps. Positive integer. */
  arcQuality?: number;
  /** Curve-approximation tolerance. Positive finite number. */
  tolerance?: number;
  /** Single-sided buffer; meaningful for polyline layers. */
  type?: 'left' | 'right' | 'outer' | 'inner';
  /** Forwarded to mapshaper; its current buffer implementation selects planar or geodetic computation from the dataset CRS. */
  planar?: boolean;
  /** Enable the v2 buffering algorithm. */
  v2?: boolean;
  /** Max path segments per buffer slice. Performance knob. Positive int. */
  sliceLength?: number;
  /** Backtrack distance, mapshaper-internal performance knob. Positive int. */
  backtrack?: number;
}

/** Options for `Emap.explodeLayer`. */
export interface ExplodeOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Layer name (or id) of the layer whose multi-part features will be split. */
  target: string;
}

/** Options for `Emap.innerlinesLayer`. */
export interface InnerlinesOptions {
  /** Source ID containing the polygon target layer. */
  source: string;
  /** Layer name (or id) of the polygon layer to extract shared edges from. */
  target: string;
  /**
   * Optional polygon-boundary filter expression. Evaluated with `A` and `B`
   * in scope — the two polygons on either side of each candidate boundary —
   * so e.g. `A.STATE !== B.STATE` keeps only inter-state borders. Mirrors
   * mapshaper's `-innerlines where=...`.
   */
  where?: string;
  /** Optional name for the output polyline layer. */
  name?: string;
  /**
   * If true, the original polygon layer is preserved alongside the new
   * polyline layer (mapshaper's `no-replace` flag). Default replaces.
   */
  noReplace?: boolean;
}

/**
 * Options for `Emap.filterIslands` — drop tiny disconnected polygon
 * parts (e.g. cartographic cleanup of digitisation noise). Wraps
 * mapshaper's `-filter-islands`.
 *
 * Supply at least one of `minArea` / `minVertices` — mapshaper requires
 * a threshold or it's a no-op.
 */
export interface FilterIslandsOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Layer name (or id) of the polygon layer to clean. */
  target: string;
  /** Drop islands smaller than this area (source-CRS units²). */
  minArea?: number;
  /** Drop islands with at most this many vertices (excluding the closing duplicate). */
  minVertices?: number;
  /**
   * After dropping islands, also drop features whose shape array becomes
   * empty (mapshaper's `remove-empty`). Defaults to keeping empties.
   */
  removeEmpty?: boolean;
}

/**
 * Options for `Emap.filterSlivers` — drop sliver polygons (tiny
 * polygons left over from clip / erase / dissolve operations). Wraps
 * mapshaper's `-filter-slivers`.
 */
export interface FilterSliversOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Layer name (or id) of the polygon layer to clean. */
  target: string;
  /**
   * Minimum area in square metres when the source CRS is known, or squared
   * source-coordinate units otherwise. Required by emap; mapshaper otherwise
   * derives an automatic sliver threshold.
   */
  minArea: number;
  /**
   * Use a perimeter-weighted area metric (mapshaper's `weighted` flag).
   * Better for elongated slivers where bare area undershoots the
   * "looks like a sliver" intuition.
   */
  weighted?: boolean;
}

/**
 * Options for `Emap.filterGeom` — geometric (vs attribute) filter.
 * Currently mapshaper's `-filter-geom` only supports a single bbox
 * predicate, so the option is required. Use `filterFeatures` for
 * attribute predicates (`expression`).
 */
export interface FilterGeomOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Layer name (or id) to filter in place. */
  target: string;
  /**
   * Bounding box `[xmin, ymin, xmax, ymax]` in source coords. Features
   * whose geometry intersects this box are kept; the rest are dropped.
   */
  bbox: [number, number, number, number];
}

/**
 * Options for `Emap.affineLayer` — apply an affine transform to every
 * vertex in a layer (or the whole dataset if `target` is omitted).
 * Wraps mapshaper's `-affine`.
 *
 * Distinct from `editSession.beginAffineSession()`: that one is
 * selection-driven (transform only the selected features and split
 * shared arcs first); this op transforms an entire layer in one shot
 * with no shared-arc handling.
 */
export interface AffineLayerOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Layer name (or id). When omitted, the whole dataset is transformed. */
  target?: string;
  /** Translate by `[dx, dy]` in source coords. */
  shift?: [number, number];
  /** Rotate by this many degrees (positive = counter-clockwise). */
  rotate?: number;
  /**
   * Scale factor. A single number scales uniformly; a `[sx, sy]` pair
   * scales each axis independently.
   */
  scale?: number | [number, number];
  /**
   * Anchor `[x, y]` for rotation / scale. Defaults to the layer's
   * bbox centre when omitted.
   */
  anchor?: [number, number];
  /**
   * Optional JS predicate — only features matching `where` are
   * transformed. Subject to `expressionPolicy` gating.
   */
  where?: string;
}

/**
 * Options for `Emap.intersectionPointsLayer`. Materializes the
 * self-intersection points of a polygon or polyline target as a new
 * point layer in the same source's dataset.
 */
export interface IntersectionPointsLayerOptions {
  /** Source ID containing the target. */
  source: string;
  /** Polygon or polyline layer name (or id) whose self-intersections will be extracted. */
  target: string;
  /**
   * Optional name for the new point layer. Defaults to
   * `${target}-intersections`. Must not collide with an existing layer
   * in the same dataset.
   */
  name?: string;
  /**
   * Override the auto-derived intersection-tolerance epsilon. Forwarded
   * to `findSegmentIntersections.tolerance`. Source-CRS units. Must be
   * a positive finite number when supplied.
   */
  tolerance?: number;
}

/**
 * Options for exporting one detached, projected layer via mapshaper's `-proj`.
 * The current map is never modified. `crs` accepts EPSG codes (`'EPSG:3857'`),
 * named aliases (`'webmercator'`, `'robinson'`), or full Proj.4 definitions
 * (`'+proj=utm +zone=10'`).
 *
 * @example
 * const output: ProjectLayerOutputOptions = { format: 'geojson', filename: 'projected.geojson' };
 */
export interface ProjectLayerOutputOptions {
  /** Browser export format. Defaults to `geojson`. */
  format?: ExportFormat;
  /** Suggested local filename returned with the Blob. Defaults from the target layer and format. */
  filename?: string;
}

/**
 * Detached file returned after projecting a layer for export.
 *
 * @example
 * function downloadProjectedLayer(result: ProjectLayerExport) {
 *   const url = URL.createObjectURL(result.blob);
 * }
 */
export interface ProjectLayerExport {
  /** Detached projected file content; save it with a download link or file picker. */
  blob: Blob;
  /** Suggested local filename. */
  filename: string;
  /** Format used to create the Blob. */
  format: ExportFormat;
}

export interface ProjectOptions {
  /** Source ID containing the layer to export. */
  source: string;
  /** Destination CRS. Required, non-empty after trimming. */
  crs: string;
  /** Layer name or id to project on an isolated dataset copy. */
  target: string;
  /**
   * Source CRS override. Useful when the dataset doesn't have a stored
   * CRS or when the stored value is wrong. Same string formats as `crs`.
   */
  init?: string;
  /**
   * Add intermediate vertices along straight segments to approximate
   * curves under the destination projection (mapshaper's `densify` flag).
   * Recommended when projecting from EPSG:4326 to azimuthal or pseudo-
   * cylindrical projections to avoid visible angular distortion of long
   * geodesic segments.
   */
  densify?: boolean;
  /** Detached browser-file output. The projected data is never loaded into the current map. */
  output?: ProjectLayerOutputOptions;
}

/**
 * Modes for `Emap.pointsLayer`, mapping 1:1 to mapshaper's mutually
 * exclusive `-points` flags.
 */
export type PointsMode =
  | 'centroid'
  | 'inner'
  | 'vertices'
  | 'endpoints'
  | 'midpoints'
  | 'interpolated';

/**
 * Options for `Emap.linesLayer`. Converts a polygon `target` into a
 * polyline layer made of its boundary arcs. With `fields`, the boundaries
 * are emitted hierarchically by category (e.g. outer hull vs. inter-region
 * boundaries vs. inter-subregion boundaries).
 */
export interface LinesOptions {
  /** Source ID containing the polygon target. */
  source: string;
  /** Polygon layer name (or id) to extract boundaries from. */
  target: string;
  /**
   * Optional category fields. Each polygon boundary inherits the value of
   * the most-coarse field that differs across it; mapshaper emits the
   * boundary at the topmost layer in the hierarchy.
   */
  fields?: string[];
  /** Optional name for the new polyline layer. */
  name?: string;
  /** Keep the original polygon layer alongside the new polyline output. */
  noReplace?: boolean;
}

/**
 * Options for `Emap.polygonsLayer`. Inverse of {@link LinesOptions} —
 * forms enclosed polygons from a polyline target.
 */
export interface PolygonsOptions {
  /** Source ID containing the polyline target. */
  source: string;
  /** Polyline layer name (or id) to be polygonized. */
  target: string;
  /**
   * Gap-snapping tolerance in source-CRS units. Forwarded only when
   * positive; otherwise mapshaper picks its own default.
   */
  gapTolerance?: number;
  /**
   * If true, take the fast path that assumes the input is already a layer
   * of closed paths (mapshaper's `from-rings` flag).
   */
  fromRings?: boolean;
}

/** Options for `Emap.pointsLayer`. */
export interface PointsOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Layer name (or id) of the layer whose points will be extracted. */
  target: string;
  /**
   * Extraction mode. Each mode constrains the input geometry: `centroid` /
   * `inner` need polygons; `midpoints` / `interpolated` need polylines;
   * `vertices` / `endpoints` accept either polygons or polylines.
   */
  type: PointsMode;
  /**
   * Sample interval in source-CRS units. Required (and must be positive) for
   * `type: 'interpolated'`; ignored otherwise.
   */
  interval?: number;
  /** Optional name for the output point layer. */
  name?: string;
  /** Keep the original layer alongside the new point layer (mapshaper's `no-replace`). */
  noReplace?: boolean;
}
