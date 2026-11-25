/**
 * Options for `Emap.dissolveLayer`. With no `field` / `fields`, mapshaper
 * merges every feature in the target layer into one. With a grouping key,
 * features sharing that key's value are merged together.
 *
 * `field` is shorthand for the single-field case; `fields` is the
 * multi-field array form. They are mutually exclusive — supplying both
 * is a configuration error and the call returns `false`.
 */
export interface DissolveOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Layer name (or id) of the layer to dissolve. */
  target: string;
  /**
   * Optional single attribute field to group features by. Convenience
   * shorthand for `fields: [field]`. Mutually exclusive with `fields`.
   */
  field?: string;
  /**
   * Multi-field group-by. Invalid entries are rejected with a validation
   * error. An empty array is treated as if unset.
   */
  fields?: string[];
  /**
   * Fields whose numeric values should be summed across each dissolved
   * group (mapshaper's `sum-fields=` option). Invalid entries are rejected.
   */
  sumFields?: string[];
  /**
   * Fields whose values should be carried through the dissolve unchanged
   * (mapshaper's `copy-fields=` option). The first feature in each group
   * provides the value. Invalid entries are rejected.
   */
  copyFields?: string[];
  /**
   * Custom JS aggregation expression evaluated per dissolve group
   * (mapshaper's `calc=` option). Has access to the standard mapshaper
   * aggregation context. Forwarded verbatim, quoted.
   */
  calc?: string;
  /**
   * Pre-filter expression — only records where `where` evaluates truthy
   * are included in the dissolve (mapshaper's `where=` option).
   */
  where?: string;
  /**
   * Make multipart features instead of dissolving polygon boundaries
   * (mapshaper's `multipart` flag).
   */
  multipart?: boolean;
  /** Optional name for the output layer (mapshaper's `name=` option). */
  name?: string;
  /** Keep the original layer alongside the new dissolved output. */
  noReplace?: boolean;
}

/** Options for `Emap.snapLayer`. */
export interface SnapOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Layer name (or id) of the layer to snap. */
  target: string;
  /**
   * Snap distance in source-CRS units. When omitted, mapshaper picks a
   * small default based on the dataset.
   */
  interval?: number;
  /** Snap only line endpoints (mapshaper's `endpoints` flag). */
  endpoints?: boolean;
  /** Round all coordinates to a given decimal precision (e.g. 0.000001). */
  precision?: number;
  /**
   * Run a post-snap intersection-cut pass to repair geometry artefacts
   * introduced by rounding / snapping (mapshaper's `fix-geometry` flag).
   * Recommended when `precision` or `interval` aggressively collapse
   * vertices.
   */
  fixGeometry?: boolean;
}

/**
 * Options for `Emap.rebuildTopology`. Forwarded into mapshaper's
 * `addIntersectionCuts` (with snake_case key conversion).
 */
export interface RebuildTopologyOptions {
  /** Source ID whose dataset will be rebuilt. */
  source: string;
  /**
   * Coincident-vertex snap distance in source-CRS units. When omitted,
   * mapshaper auto-detects based on the dataset bounds.
   */
  snapInterval?: number;
  /**
   * Skip the snap pre-pass entirely. Faster, but won't fix near-coincident
   * vertices that should share an arc.
   */
  noSnap?: boolean;
  /**
   * Force a `buildTopology` rerun even when the cut-detection pass found
   * no changes. Useful after pure translates that didn't intersect anything
   * new but still need shared arcs re-derived against neighbours.
   */
  rebuildTopology?: boolean;
}

/** Options for `Emap.checkGeometry`. Read-only topology validation. */
export interface CheckGeometryOptions {
  /** Source ID whose dataset will be inspected. */
  source: string;
  /**
   * Override the auto-derived intersection-tolerance epsilon. Forwarded to
   * `findSegmentIntersections.tolerance`. Source-CRS units.
   */
  tolerance?: number;
}

/** Result shape returned from `Emap.checkGeometry`. */
export interface GeometryCheckReport {
  /** `true` iff the report has zero issues across every category. */
  ok: boolean;
  /** Detected segment-intersection points. */
  intersections: Array<{ x: number; y: number }>;
  /** Convenience: `intersections.length`. */
  intersectionCount: number;
}

/** Simplification algorithm exposed by mapshaper's `-simplify`. */
export type SimplifyMethod = 'dp' | 'visvalingam' | 'weighted';

/**
 * Options for `Emap.simplifyLayer`. Exactly one of `percentage`,
 * `interval`, or `resolution` MUST be supplied — they correspond to
 * mapshaper's three threshold modes and are mutually exclusive.
 */
export interface SimplifyOptions {
  /** Source ID. Simplification operates on the source's shared arcs. */
  source: string;
  /**
   * Optional layer name to scope the operation. When omitted, simplify
   * applies to every layer in the source dataset (mapshaper CLI default).
   */
  target?: string;
  /**
   * Percentage of removable vertices to retain, e.g. `10` → `10%`. Must be
   * within `[0, 100]`. Mutually exclusive with `interval` and `resolution`.
   */
  percentage?: number;
  /**
   * Output resolution as a positive distance in source-CRS units. Mutually
   * exclusive with `percentage` and `resolution`.
   */
  interval?: number;
  /**
   * Output resolution as a grid string (e.g. `"1000x500"`). Mutually
   * exclusive with `percentage` and `interval`.
   */
  resolution?: string;
  /**
   * Simplification algorithm. Default is `'weighted'` (weighted-Visvalingam),
   * matching mapshaper's CLI default.
   */
  method?: SimplifyMethod;
  /** Weighted-Visvalingam coefficient (mapshaper default 0.7). */
  weighting?: number;
  /** Treat coordinates as planar (degrees), not 3D spherical. */
  planar?: boolean;
  /** Keep small polygon features that would otherwise vanish. */
  keepShapes?: boolean;
  /** Pin vertices that lie on the dataset bounding box. */
  lockBox?: boolean;
  /** Skip the post-simplify topology repair pass. */
  noRepair?: boolean;
}

/**
 * Options for `Emap.cleanLayer`. Heavy topology-repair pass — O(N²) on
 * polygon counts in the worst case — so opt in via explicit invocation. Every
 * field is optional; omitting them lets mapshaper apply its built-in defaults.
 */
export interface CleanOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Layer name (or id) of the polygon layer to clean. */
  target: string;
  /**
   * Maximum area (in source-CRS units²) of gaps to fill in. Gaps larger
   * than this are kept as holes. Maps to mapshaper's `gap-fill-area=N`.
   */
  gapFillArea?: number;
  /**
   * Sliver-detection sensitivity, typically `0..1`. Lower keeps more
   * features; higher removes more. Maps to `sliver-control=N`.
   */
  sliverControl?: number;
  /** Coincident-vertex snap distance for the topology-build pre-pass. */
  snapInterval?: number;
  /** Skip the snap pre-pass entirely (mapshaper's `no-snap` flag). */
  noSnap?: boolean;
  /**
   * Allow output polygons to overlap (disables gap fill).
   * Maps to mapshaper's `allow-overlaps` flag.
   */
  allowOverlaps?: boolean;
  /**
   * Tie-breaking rule when overlapping polygons are merged: which input
   * record's attributes win. Maps to `overlap-rule=...`.
   */
  overlapRule?: 'min-id' | 'max-id' | 'min-area' | 'max-area';
  /**
   * Keep features with null geometry instead of removing them.
   * Maps to mapshaper's `allow-empty` flag.
   */
  allowEmpty?: boolean;
  /**
   * Fix CW/CCW winding-order errors in polygon rings.
   * Maps to mapshaper's `rewind` flag.
   */
  rewind?: boolean;
  /**
   * Only delete unused arcs, don't repair gaps / overlaps.
   * Maps to mapshaper's `only-arcs` flag.
   */
  onlyArcs?: boolean;
  /**
   * Skip the arc-dissolve sub-step.
   * Maps to mapshaper's `no-arc-dissolve` flag.
   */
  noArcDissolve?: boolean;
}

/** Options for `Emap.mosaicLayer`. */
export interface MosaicOptions {
  /** Source ID containing the target polygon layer. */
  source: string;
  /** Layer name (or id) of the polygon layer to flatten. */
  target: string;
  /** Snap distance for the topology-build pre-pass (mapshaper's `snap-interval=`). */
  snapInterval?: number;
  /** Skip the snap pre-pass entirely (mapshaper's `no-snap` flag). */
  noSnap?: boolean;
  /** Keep the original layer alongside the new mosaic (mapshaper's `no-replace`). */
  noReplace?: boolean;
  /** Optional name for the output layer. */
  name?: string;
  /**
   * JS expression evaluated per output mosaic feature to compute aggregate
   * attribute values (mapshaper's `calc=` option). The expression has access
   * to the standard mapshaper aggregation context — `sum()`, `min()`,
   * `max()`, `count()`, etc. — over the records that contributed to the
   * mosaic feature. Forwarded verbatim, quoted.
   */
  calc?: string;
}

/** Options for `Emap.unionLayers`. Requires `targets.length >= 2`. */
export interface UnionOptions {
  /** Source ID containing every target layer. */
  source: string;
  /** Two or more polygon layer names to overlay. */
  targets: string[];
  /** Optional list of fields to retain in the output. */
  fields?: string[];
  /** Optional name for the output layer. */
  name?: string;
  /** Keep the original layers alongside the new union output. */
  noReplace?: boolean;
}

/**
 * Options for `Emap.divideLayer`. Splits a polyline `target` layer at
 * the boundaries of a polygon `divider` layer (both in the same source) and
 * copies the underlying polygon's attributes onto each resulting line
 * segment.
 */
export interface DivideOptions {
  /** Source ID containing both target and divider layers. */
  source: string;
  /** Polyline layer name (or id) to be cut by polygon boundaries. */
  target: string;
  /** Polygon layer name (or id) used as the divider. */
  divider: string;
  /**
   * Polygon fields to copy onto each line segment. Defaults to all fields of
   * the divider layer.
   */
  fields?: string[];
  /** Replace existing same-named fields on the line records. */
  force?: boolean;
}
