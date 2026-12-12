// Why this exists: the codebase reaches into `mapshaper.internal.*` from 13
// production modules across 28 distinct symbols. Mapshaper has no stability
// promise on these — they are versioned along with the public CLI but the
// shapes shift between minor releases. Concentrating every call here lets a
// future mapshaper upgrade fail (or be forwarded to a shim) in exactly one
// file instead of thirteen.

import { copyDatasetForExport } from './export-snapshot';
import { prepareDisplayLod as buildDisplayLod } from './display-lod';
import { createCrsResolver } from '../../domain/geo/crs-resolver';
import type { GeographicCoordinateTransformer } from '../../domain/geo/coordinate-transformer';
import { bindLayerFields, copyTableFieldOrder } from '../../domain/source/layer-fields';
import { registerNativeTableRecordStorage } from '../../domain/source/table-storage';
import { yieldToHost } from '../../shared/yield-to-host';
import type {
  PackedSession,
  ParsedCommand,
  RunnerInputFiles,
} from '../../shared/types/mapshaper-commands';
import {
  exportDatasetSession,
  restoreDatasetSession,
  runDatasetCommands,
  runParsedCommands,
} from './command-pipeline';
import {
  absArcId,
  readDataTableRows,
  type AppendedArc,
  type ArcCollection,
  type ArcVertexData,
  type DataTable,
  type DataTableRow,
  type MapshaperDataFactory,
  type MapshaperDataset,
  type MapshaperLayer,
  type PathShape,
} from '../../shared/types/mapshaper-types';
import mapshaper from 'mapshaper';
import mproj from 'mproj';

export { attachWorkerLayerIds } from './command-pipeline';
export type {
  PackedSession,
  ParsedCommand,
  RunnerInputFiles,
} from '../../shared/types/mapshaper-commands';
export type { AppendedArc } from '../../shared/types/mapshaper-types';
export type { GeographicCoordinateTransformer } from '../../domain/geo/coordinate-transformer';

/** Single export-file output — `exportFileContent` / `exportPackedDatasets` shape. */
export interface ExportedFile {
  filename: string;
  content: string | Uint8Array | ArrayBuffer;
}

/** A single segment-intersection record; mapshaper carries extra fields we don't expose. */
export interface SegmentIntersection {
  x: number;
  y: number;
  [key: string]: unknown;
}

/** Bounding box returned by `getDatasetBounds` / `getLayerBounds`. */
export interface MapshaperBBox {
  xmin: number;
  ymin: number;
  xmax: number;
  ymax: number;
}

/** Result from mapshaper.geom.getPointToShapeInfo; only distance is consumed. */
export interface PointToShapeInfo {
  distance: number;
  [key: string]: unknown;
}

/**
 * A point where an arc segment is split, keyed by its start vertex id.
 *
 * @example
 * const cut: ArcCutPoint = { x: 121.5, y: 31.2, i: 42 };
 */
export interface ArcCutPoint {
  x: number;
  y: number;
  i: number;
}

/**
 * Handle over mapshaper's internal `PathImporter` — the same streaming
 * builder mapshaper's own GeoJSON / Shapefile importers feed. Lets the
 * Arrow module construct a dataset directly from coordinate buffers
 * without a GeoJSON intermediate. Call `startShape` once per feature,
 * then zero or more import* calls, then `done()`.
 */
export interface PathImporterHandle {
  startShape(properties?: Record<string, unknown>): void;
  /** Import a polygon ring; mapshaper fixes winding from the signed area. */
  importRing(points: Array<[number, number]>, isHole?: boolean): void;
  importLine(points: Array<[number, number]>): void;
  importPoints(points: Array<[number, number]>): void;
  done(): MapshaperDataset;
}

/** One exported path from {@link MapshaperAdapter.exportPathData}. */
export interface ExportedPath {
  points: Array<[number, number]>;
  pointCount: number;
  /** Signed planar area (polygons only): positive = shell, negative = hole. */
  area?: number;
  /** Signed arc ids making up this path (input shape part). */
  ids?: number[];
  /** mapshaper Bounds object; callers read xmin/ymin/xmax/ymax. */
  bounds?: MapshaperBBox;
}

/** Result of {@link MapshaperAdapter.exportPathData} / `exportPointData`. */
export interface ExportedPathData {
  pathData: ExportedPath[];
  pointCount: number;
}
/**
 * The mapshaper internal API surface the editor depends on. Methods are
 * grouped by purpose to make it obvious which mapshaper subsystem each one
 * pokes; signatures match the underlying mapshaper functions exactly so the
 * default adapter implementation can stay a one-line delegation.
 */
export interface MapshaperAdapter extends MapshaperDataFactory {
  /**
   * Rebuild an opaque mixed projection created by another Mapshaper distribution.
   * Supply its original frames and return an independent projection with fresh native methods.
   * The bundled Mapshaper records its frames automatically.
   */
  cloneProjectionForExport?(projection: MapshaperRuntimeCrs): MapshaperRuntimeCrs;
  /**
   * Move every vertex in `vertexIds` to `to`, preserving topology. Mapshaper
   * mutates the per-arc `xx`/`yy` slices in place and updates affected arc
   * bounds. Used by VertexMoveCommand for both do() and undo().
   */
  snapVertices(vertexIds: number[], to: [number, number], arcs: ArcCollection): void;

  /**
   * Insert `point` immediately before the global vertex index `vertexIndex`,
   * shifting the rest of the arc forward.
   */
  insertVertex(arcs: ArcCollection, vertexIndex: number, point: [number, number]): void;

  /** Remove the vertex at the given global vertex index. */
  deleteVertex(arcs: ArcCollection, vertexIndex: number): void;

  /** Append a new empty arc to the collection; subsequent `appendVertex`
   *  calls write into it. */
  appendEmptyArc(arcs: ArcCollection): void;

  /**
   * Append `[x, y]` onto the arc most recently created via `appendEmptyArc`.
   * Mapshaper resolves the target arc implicitly; pass the coord pair
   * directly (mapshaper accepts `[x, y]` rather than separate args).
   */
  appendVertex(arcs: ArcCollection, point: [number, number]): void;

  /**
   * Append one arc holding `points` in a single allocation and return its id.
   * `appendEmptyArc` + per-point `appendVertex` copies the whole vertex table
   * on every point (mapshaper's `insertVertex`), which is quadratic for long
   * rings; this batches the copy to O(existing + points) once.
   */
  appendArc(arcs: ArcCollection, points: readonly (readonly [number, number])[]): number;

  /** Pop the most recently appended arc. Used by FeatureCreateCommand.undo. */
  deleteLastArc(arcs: ArcCollection): void;
  /**
   * Batch arc append. Returns the id of the first appended arc
   * (`arcs.size()` at call time). Preserves the retained interval
   * (`updateVertexData` resets it to 0 — saved and restored here). When
   * the collection keeps simplification thresholds (`zz`), appended arcs
   * missing `zz` are filled with `Infinity` (always retained), mirroring
   * `appendArc`.
   */
  appendArcs(arcs: ArcCollection, arcsToAppend: AppendedArc[]): number;

  /**
   * Truncates back to `targetArcCount` arcs, dropping tail vertex data in
   * one pass. Preserves the retained interval. Throws when the target
   * exceeds the current arc count — silently dropping arcs appended by
   * someone else would corrupt history invariants.
   */
  truncateArcs(arcs: ArcCollection, targetArcCount: number): void;

  /**
   * Find every vertex id that shares the same topological node as the
   * vertex closest to `point` within the given `shape`. Returns an empty
   * array when no vertex is close enough.
   */
  findNearestVertices(point: [number, number], shape: number[][], arcs: ArcCollection): number[];

  /**
   * Resolve a global vertex index back to its parent arc id, given the
   * `ii` (per-arc start-index) array from `ArcCollection.getVertexData()`.
   * Used by VertexEditControl when mapping a vertex hit to a single arc.
   */
  findArcIdFromVertexId(vertexId: number, ii: Int32Array | Uint32Array): number;

  /**
   * Walk every segment of every arc referenced by `shape`, invoking `cb`
   * with the (i, j) global-vertex pair plus the shared `xx` / `yy`
   * arrays. Used by VertexEditControl to find the closest edge under
   * the cursor for drag-to-insert.
   */
  forEachSegmentInShape(
    shape: number[][],
    arcs: ArcCollection,
    cb: (i: number, j: number, xx: Float64Array, yy: Float64Array) => void,
  ): void;

  /**
   * Project (px, py) onto the segment from (ax, ay) to (bx, by). The
   * returned coord is clamped to the segment endpoints when the
   * projection falls outside them. `snapArg` mirrors mapshaper's
   * snap-tolerance argument and is forwarded as-is.
   */
  findClosestPointOnSeg(
    px: number,
    py: number,
    ax: number,
    ay: number,
    bx: number,
    by: number,
    snapArg: number,
  ): [number, number];

  /**
   * Pre-pass run by every overlay command (clip / dissolve / union / …):
   * inserts vertices at every detected segment intersection and rebuilds
   * shared-arc topology. Mutates `dataset.arcs` in place. Surfaces as
   * `Emap.ops.rebuildTopology()` when called explicitly.
   */
  addIntersectionCuts(
    dataset: MapshaperDataset,
    opts?: {
      snap_interval?: number;
      no_snap?: boolean;
      rebuild_topology?: boolean;
    },
  ): void;

  /**
   * Split arcs at the supplied points and remap every affected layer path to
   * the divided arc ids.
   */
  insertCutPoints(dataset: MapshaperDataset, points: ArcCutPoint[]): void;

  /** Build polygon tiles from only the supplied absolute arc ids. */
  buildPolygonMosaic(arcs: ArcCollection, arcIds: ReadonlySet<number>): PathShape[];

  /**
   * Split polygon parts that revisit a topological node into simple rings.
   * Shapefile, TopoJSON and GeoParquet encoders may represent a hole tangent
   * to its shell as one pinched part; mapshaper's splitter restores the
   * explicit shell + hole representation expected by ring editing. Mutates
   * polygon shapes in place.
   */
  splitSelfIntersectingPolygonRings(dataset: MapshaperDataset): void;

  getShapeArea(shape: PathShape, arcs: ArcCollection): number;
  getShapePerimeter(shape: PathShape, arcs: ArcCollection): number;
  getShapeAnchor(shape: PathShape, arcs: ArcCollection): [number, number] | null;

  /** Drop arcs that no remaining layer path references. */
  cleanArcReferences(dataset: MapshaperDataset): void;

  /**
   * Read-only segment-intersection scan; populates the report consumed
   * by `Emap.ops.checkGeometry`. Does NOT mutate the arcs.
   */
  findSegmentIntersections(
    arcs: ArcCollection,
    opts?: { tolerance?: number },
  ): SegmentIntersection[];

  /**
   * Materialise a multi-point layer at every intersection found by
   * {@link findSegmentIntersections}. Used by
   * `Emap.ops.intersectionPointsLayer` to expose intersections as a
   * pickable / editable layer.
   */
  getIntersectionLayer(
    intersections: SegmentIntersection[],
    target: MapshaperLayer,
    arcs: ArcCollection,
  ): MapshaperLayer;

  /**
   * Average segment length across the arc collection. Used by
   * `DisplayArcs` to pick a sensible per-frame simplification floor.
   */
  getAvgSegment(arcs: ArcCollection): number;

  /**
   * Fast (non-Visvalingam) simplification: drops vertices below a
   * length threshold. Used to pre-build a coarse "always-on" LOD copy
   * the renderer falls back to at zoomed-out scales.
   */
  simplifyArcsFast(arcs: ArcCollection, segLength: number): ArcCollection;

  distance2D(ax: number, ay: number, bx: number, by: number): number;

  getPointToShapeInfo(
    x: number,
    y: number,
    shape: number[][],
    arcs: ArcCollection,
  ): PointToShapeInfo;

  testPointInPolygon(x: number, y: number, shape: number[][], arcs: ArcCollection): boolean;

  /**
   * Returns `true` iff the layer carries renderable shape data (a
   * `geometry_type` plus a non-empty `shapes` array). Used by the
   * projection module to decide whether a layer participates in the
   * extent rebuild.
   */
  layerHasGeometry(layer: MapshaperLayer): boolean;

  /**
   * Bounds of one layer's shapes against an arc collection. Returns a
   * mapshaper-internal Bounds-like object — typed loosely because the
   * caller only reads `xmin/ymin/xmax/ymax`.
   */
  getLayerBounds(layer: MapshaperLayer, arcs?: ArcCollection): MapshaperBBox;

  /** Bounding box across every layer in the dataset. */
  getDatasetBounds(dataset: MapshaperDataset): MapshaperBBox;

  /**
   * Pack one or more datasets into a structured-clone-friendly object
   * suitable for `postMessage` (worker round-trips) or
   * {@link pack} (`.msx` snapshot bytes). `compact: true` bakes
   * simplification thresholds into `zz` and gzip-compresses arc
   * buffers; `false` skips that for the worker pipeline.
   */
  exportDatasetsToPack(
    datasets: MapshaperDataset[],
    opts?: { compact?: boolean },
  ): Promise<PackedSession>;

  /**
   * Inverse of {@link exportDatasetsToPack}. Decodes a packed session
   * (typically produced by the worker) back into live datasets.
   */
  restoreSessionData(packed: PackedSession): Promise<{ datasets: MapshaperDataset[] }>;

  /** Materialise a `.msx` snapshot byte buffer from a packed session. */
  pack(obj: PackedSession): Uint8Array;

  /** Inverse of {@link pack}: `.msx` bytes → packed session object. */
  unpackSessionData(bytes: Uint8Array): Promise<PackedSession>;

  /** Convenience: pack + bytes in one call (`.msx` export pipeline). */
  exportPackedDatasets(
    datasets: MapshaperDataset[],
    opts?: { compact?: boolean },
  ): Promise<ExportedFile[]>;

  /** Plain-text export (GeoJSON / TopoJSON). */
  exportFileContent(
    dataset: MapshaperDataset,
    opts: { format: string; no_quantization?: boolean },
  ): ExportedFile[];

  /** New streaming dataset builder (mapshaper's internal `PathImporter`). */
  createPathImporter(opts?: Record<string, unknown>): PathImporterHandle;

  /**
   * Post-import cleanup pass (duplicate-point removal, defective-path
   * dropping) mapshaper's own importers run before topology building.
   */
  cleanPathsAfterImport(dataset: MapshaperDataset, opts?: Record<string, unknown>): void;

  /** Convert imported per-ring arcs into shared-arc topology in place. */
  buildTopology(dataset: MapshaperDataset): void;

  /**
   * Per-feature absolute coordinates for export, traversing arcs in shape
   * order (reversed arcs walked backwards). `type` selects ring-validity
   * rules; polygons get a signed `area` per path (shell > 0, hole < 0).
   */
  exportPathData(
    shape: number[][] | null,
    arcs: ArcCollection,
    type: 'polygon' | 'polyline',
  ): ExportedPathData;

  /**
   * Winding-number test of point (x, y) against the ring formed by the
   * signed arc ids. Non-zero = inside. Used by the Arrow module's
   * hole-to-shell grouping (port of mapshaper's groupPolygonRings).
   */
  testPointInRing(x: number, y: number, ids: number[], arcs: ArcCollection): number;

  /**
   * Copies `dataset` with separate arc storage, shape arrays, and attribute
   * tables. Dataset edits can modify the copy while retaining the original
   * for undo.
   */
  copyDataset(dataset: MapshaperDataset): MapshaperDataset;

  /** Prepare a detached projection in CPU slices, or return null for the CLI path. */
  prepareReprojectDataset?(
    dataset: MapshaperDataset,
    targetCrs: string,
    assertCurrent: () => void,
  ): Promise<MapshaperDataset | null>;

  /**
   * Run a CLI-style command string starting with `-i` (import) and resolve
   * with the first default-target dataset. `inputFiles` is injected as the
   * import command's `input` option, matching the GUI import path.
   */
  runImport(cmd: string, inputFiles: RunnerInputFiles): Promise<MapshaperDataset>;

  /**
   * Run a CLI-style command (sans `-i`) against an existing dataset and
   * resolve with the resulting dataset. `inputFiles` is forwarded to every
   * parsed command's `options.input` so `-join FILE` / similar can resolve
   * relative names. Rejects if mapshaper produced no default target
   * (no-op command — see PR-21 / L1).
   */
  runOnDataset(
    cmd: string,
    dataset: MapshaperDataset,
    inputFiles?: RunnerInputFiles,
  ): Promise<MapshaperDataset>;

  /**
   * Variant of {@link runOnDataset} that accepts a pre-parsed
   * `ParsedCommand[]` and skips the CLI parser entirely. Op modules
   * use this so option values flow as typed JS (numbers / arrays /
   * booleans) rather than as tokens interpolated into a shell-like
   * grammar — eliminates the entire quoting / escaping concern.
   *
   * `inputFiles` is wired onto every command's `options.input` exactly
   * like the string variant, so `-join FILE` works the same way.
   */
  runOnDatasetParsed(
    commands: ParsedCommand[],
    dataset: MapshaperDataset,
    inputFiles?: RunnerInputFiles,
  ): Promise<MapshaperDataset>;
}

interface MapshaperProjectionInternals {
  parseCrsString(crs: string): unknown;
  wkt1ToProj(wkt: string): string;
  getDatasetCRS(dataset: MapshaperDataset): unknown;
  isLatLngCRS(crs: unknown): boolean;
  crsAreEqual(source: unknown, destination: unknown): boolean;
  getProjTransform2(
    source: unknown,
    destination: unknown,
  ): (x: number, y: number) => [number, number] | null;
  copyRecord(record: Record<string, unknown>): Record<string, unknown>;
}

interface MprojInternals {
  get_normalized_proj_defn(projection: unknown): string;
  wkt2_to_proj4(wkt: string): string;
  wkt_from_proj4(definition: string): string;
  mproj_search_libcache(name: string): string | null;
  mproj_insert_libcache(name: string, contents: string): void;
}

interface MprojProjection {
  is_latlong?: boolean;
  a?: number;
  es?: number;
  from_greenwich?: number;
}
interface MprojCoordinateApi {
  pj_inv(
    point: { x: number; y: number },
    projection: MprojProjection,
  ): { lam: number; phi: number };
  pj_fwd(
    point: { lam: number; phi: number },
    projection: MprojProjection,
  ): { x: number; y: number };
  pj_transform_point(
    source: MprojProjection,
    destination: MprojProjection,
    point: [number, number],
  ): void;
}

type MapshaperRuntimeCrs = NonNullable<NonNullable<MapshaperDataset['info']>['crs']>;

const WGS84_SEMI_MAJOR_AXIS = 6378137;
const WGS84_FLATTENING = 1 / 298.257223563;
// Browser-safe WGS84 definition: the mapshaper browser bundle cannot resolve
// 'EPSG:4326' (no EPSG init files), so always hand mproj a proj4 literal.
const WGS84_PROJ4 = '+proj=longlat +datum=WGS84 +no_defs';
const EARTH_SEMI_MAJOR_AXIS_TOLERANCE = 0.01;
const EARTH_MAX_FLATTENING = 0.01;
const PROJECTION_NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const mixedProjectionRecipe = Symbol.for('@mapseekai/emap/mixed-projection/v1');

export function parseMapshaperCrs(crs: string): MapshaperRuntimeCrs {
  const projectionApi = mapshaper.internal as unknown as MapshaperProjectionInternals;
  return projectionApi.parseCrsString(crs) as MapshaperRuntimeCrs;
}

export function proj4FromWkt1(wkt: string): string | null {
  const api = mapshaper.internal as unknown as MapshaperProjectionInternals;
  try {
    return api.wkt1ToProj(wkt) || null;
  } catch {
    return null;
  }
}

export function proj4FromWkt2(wkt: string): string | null {
  const api = mproj as unknown as { internal: MprojInternals };
  try {
    return api.internal.wkt2_to_proj4(wkt) || null;
  } catch {
    return null;
  }
}

export function wkt1FromProj4(definition: string): string {
  const api = mproj as unknown as { internal: MprojInternals };
  return api.internal.wkt_from_proj4(definition);
}

export function createGeographicCoordinateTransformer(
  definition: string,
): GeographicCoordinateTransformer {
  return createCoordinateTransformer(definition);
}

export function createWgs84CoordinateTransformer(
  definition: string,
): GeographicCoordinateTransformer {
  return createCoordinateTransformer(definition, true);
}

function createCoordinateTransformer(
  definition: string,
  useWgs84 = false,
): GeographicCoordinateTransformer {
  const projection = parseMapshaperCrs(definition) as MprojProjection;
  const semiMajorAxis = projection.a;
  const eccentricitySquared = projection.es;
  const hasEllipsoid =
    Number.isFinite(semiMajorAxis) &&
    Number.isFinite(eccentricitySquared) &&
    Number(eccentricitySquared) >= 0 &&
    Number(eccentricitySquared) < 1;
  const a = hasEllipsoid ? Number(semiMajorAxis) : WGS84_SEMI_MAJOR_AXIS;
  const f = hasEllipsoid ? 1 - Math.sqrt(1 - Number(eccentricitySquared)) : WGS84_FLATTENING;
  const wgs84Projection = useWgs84 ? (parseMapshaperCrs(WGS84_PROJ4) as MprojProjection) : null;
  const mprojApi = mproj as unknown as MprojCoordinateApi;
  const transformPoint = (
    source: MprojProjection,
    destination: MprojProjection,
    point: readonly [number, number],
  ): [number, number] | null => {
    if (!Number.isFinite(point[0]) || !Number.isFinite(point[1])) return null;
    try {
      const transformed: [number, number] = [point[0], point[1]];
      mprojApi.pj_transform_point(source, destination, transformed);
      return Number.isFinite(transformed[0]) && Number.isFinite(transformed[1])
        ? transformed
        : null;
    } catch {
      return null;
    }
  };

  return {
    isGeographic: useWgs84 || projection.is_latlong === true,
    // Proj.4 does not reliably identify the celestial body. Require usable
    // ellipsoid evidence whose size and flattening are compatible with common
    // terrestrial ellipsoids, including Earth spheres, and reject unknown or
    // clearly incompatible bodies conservatively.
    isEarthCompatible:
      hasEllipsoid &&
      Math.abs(a - WGS84_SEMI_MAJOR_AXIS) / WGS84_SEMI_MAJOR_AXIS <=
        EARTH_SEMI_MAJOR_AXIS_TOLERANCE &&
      Number.isFinite(f) &&
      f >= 0 &&
      f <= EARTH_MAX_FLATTENING,
    semiMajorAxis: useWgs84 ? WGS84_SEMI_MAJOR_AXIS : a,
    flattening: useWgs84 ? WGS84_FLATTENING : f,
    inverse(point): [number, number] | null {
      if (wgs84Projection) return transformPoint(projection, wgs84Projection, point);
      if (projection.is_latlong) {
        return Number.isFinite(point[0]) && Number.isFinite(point[1]) ? [point[0], point[1]] : null;
      }

      try {
        const lp = mprojApi.pj_inv({ x: point[0], y: point[1] }, projection);
        const longitude = lp.lam * (180 / Math.PI);
        const latitude = lp.phi * (180 / Math.PI);
        return Number.isFinite(longitude) && Number.isFinite(latitude)
          ? [longitude, latitude]
          : null;
      } catch {
        return null;
      }
    },
    forward(lngLat): [number, number] | null {
      if (wgs84Projection) return transformPoint(wgs84Projection, projection, lngLat);
      if (!Number.isFinite(lngLat[0]) || !Number.isFinite(lngLat[1])) return null;
      if (projection.is_latlong) return [lngLat[0], lngLat[1]];

      try {
        const point = mprojApi.pj_fwd(
          {
            lam: (lngLat[0] * Math.PI) / 180,
            phi: (lngLat[1] * Math.PI) / 180,
          },
          projection,
        );
        return Number.isFinite(point.x) && Number.isFinite(point.y) ? [point.x, point.y] : null;
      } catch {
        return null;
      }
    },
  };
}

function normalizeMapshaperCrs(crs: string): { baseDefinition: string; primeMeridian: number } {
  const mprojApi = mproj as unknown as { internal: MprojInternals };
  const projection = parseMapshaperCrs(crs) as MprojProjection;
  const primeMeridian = projection.from_greenwich ?? 0;
  if (!Number.isFinite(primeMeridian)) {
    throw new Error('Invalid CRS with a non-finite prime meridian');
  }
  const tokens = mprojApi.internal
    .get_normalized_proj_defn(projection)
    .split(/\s+/)
    .filter((token) => token && !token.startsWith('+pm='))
    .map((token) => {
      const separator = token.indexOf('=');
      if (separator === -1) return token;
      const value = token.slice(separator + 1);
      if (!PROJECTION_NUMBER_RE.test(value)) return token;
      return `${token.slice(0, separator + 1)}${Number(value)}`;
    });
  const hasDifferentScale = tokens.some(
    (token) =>
      (token.startsWith('+k=') && token !== '+k=1') ||
      (token.startsWith('+k_0=') && token !== '+k_0=1'),
  );
  const baseTokens =
    tokens.includes('+proj=merc') && !hasDifferentScale
      ? tokens.filter((token) => token !== '+lat_ts=0')
      : tokens;
  return { baseDefinition: baseTokens.join(' '), primeMeridian };
}

export function resolveMapshaperCrsSignature(crs: string): string {
  const { baseDefinition, primeMeridian } = normalizeMapshaperCrs(crs);
  if (!primeMeridian) return baseDefinition;

  // mproj can omit +pm and its parser expects degrees without an exponent.
  const degrees = (primeMeridian / (Math.PI / 180)).toLocaleString('en-US', {
    useGrouping: false,
    maximumSignificantDigits: 17,
  });
  return `${baseDefinition} +pm=${degrees}`;
}

function mapshaperCrsEqual(left: string, right: string): boolean {
  const a = normalizeMapshaperCrs(left);
  const b = normalizeMapshaperCrs(right);
  if (a.baseDefinition !== b.baseDefinition) return false;

  // Decimal and DMS input can differ by roundoff when converted to radians.
  const maxOffset = Math.max(Math.abs(a.primeMeridian), Math.abs(b.primeMeridian));
  return Math.abs(a.primeMeridian - b.primeMeridian) <= 2 * Number.EPSILON * maxOffset;
}

function prepareBrowserEpsgAliases(): void {
  if (typeof window === 'undefined') return;
  const runtime = window as Window & { modules?: { mproj?: { internal: MprojInternals } } };
  const internal = runtime.modules?.mproj?.internal;
  if (!internal) return;

  // Native exports and older snapshots can trigger an EPSG init-file lookup in the browser.
  const epsg = internal.mproj_search_libcache('epsg') ?? '';
  const aliases = ['4326', '3857']
    .filter((code) => !epsg.includes(`<${code}>`))
    .map((code) => {
      const definition = resolveMapshaperCrsSignature(normalizeProjectCrs(`EPSG:${code}`));
      return `<${code}> ${definition} <>`;
    });
  if (aliases.length) internal.mproj_insert_libcache('epsg', [epsg, ...aliases].join('\n'));
}

function createStandaloneArcCollection(arcsToAppend: AppendedArc[]): ArcCollection {
  let pointCount = 0;
  let hasThresholds = false;
  for (let index = 0; index < arcsToAppend.length; index++) {
    const arc = arcsToAppend[index]!;
    if (arc.yy.length !== arc.xx.length || (arc.zz && arc.zz.length !== arc.xx.length)) {
      throw new Error(
        `appendArcs: arc at index ${index} has mismatched buffer lengths (xx=${arc.xx.length}, yy=${arc.yy.length}, zz=${arc.zz?.length ?? 'none'})`,
      );
    }
    pointCount += arc.xx.length;
    hasThresholds ||= arc.zz !== null && arc.zz !== undefined;
  }

  const nn = new Int32Array(arcsToAppend.length);
  const xx = new Float64Array(pointCount);
  const yy = new Float64Array(pointCount);
  const zz = hasThresholds ? new Float64Array(pointCount).fill(Infinity) : null;
  let cursor = 0;
  for (let index = 0; index < arcsToAppend.length; index++) {
    const arc = arcsToAppend[index]!;
    nn[index] = arc.xx.length;
    xx.set(arc.xx, cursor);
    yy.set(arc.yy, cursor);
    if (zz && arc.zz) zz.set(arc.zz, cursor);
    cursor += arc.xx.length;
  }
  const arcs = new mapshaper.internal.ArcCollection(nn, xx, yy);
  if (zz) arcs.setThresholds!(zz);
  return arcs;
}

export function snapshotDatasetForExport(
  source: MapshaperDataset,
  adapter: MapshaperAdapter,
  passthroughDbf: boolean,
  nativeFormat?: string,
): MapshaperDataset {
  const fresh = projectionForExport(source.info, adapter, nativeFormat);
  return copyDatasetForExport(source, adapter, passthroughDbf, mapshaper.internal, fresh);
}

function projectionForExport(
  info: MapshaperDataset['info'],
  adapter: MapshaperAdapter,
  nativeFormat?: string,
): MapshaperRuntimeCrs | 'metadata' | undefined {
  const crs = info?.crs;
  if (
    !crs ||
    !('params' in crs) ||
    !crs.params ||
    !Object.values(crs).some((value) => typeof value === 'function')
  )
    return;
  if (!('__mixed_crs' in crs)) {
    const api = mproj as unknown as { internal: MprojInternals };
    return parseMapshaperCrs(api.internal.get_normalized_proj_defn(crs));
  }

  const recipe: unknown = Reflect.get(crs, mixedProjectionRecipe);
  if (
    recipe &&
    typeof recipe === 'object' &&
    'clone' in recipe &&
    typeof recipe.clone === 'function'
  ) {
    // The bundled Mapshaper recipe rebuilds a native CRS from its recorded frames.
    return (recipe as { clone(): MapshaperRuntimeCrs }).clone();
  }
  if (adapter.cloneProjectionForExport) return adapter.cloneProjectionForExport(crs);
  if (canSerializeOpaqueProjection(adapter, nativeFormat)) return 'metadata';
  // A saved label cannot record later addFrame() calls on an opaque projection.
  throw new Error(
    'This exporter needs the original mixed projection. Supply cloneProjectionForExport on the adapter to rebuild its frames.',
  );
}

// These writers serialize existing coordinates and CRS metadata without calling a transform.
const metadataOnlyWriters = new Set(['geojson', 'topojson', 'shapefile', 'dbf', 'dsv', 'json']);
function canSerializeOpaqueProjection(adapter: MapshaperAdapter, format?: string): boolean {
  const native = DefaultMapshaperAdapter.prototype;
  if (format === 'msx')
    return (
      adapter.exportPackedDatasets === native.exportPackedDatasets &&
      adapter.cleanArcReferences === native.cleanArcReferences
    );
  return (
    format !== undefined &&
    metadataOnlyWriters.has(format) &&
    adapter.exportFileContent === native.exportFileContent
  );
}

function restoreCutPointThresholds(
  arcs: ArcCollection,
  before: ArcVertexData,
  firstDestBySource: ArrayLike<number>,
  retainedInterval: number,
): void {
  if (!before.zz) return;
  const after = arcs.getVertexData!();
  const thresholds = new Float64Array(after.xx.length).fill(Infinity);

  for (let sourceArcId = 0; sourceArcId < firstDestBySource.length; sourceArcId++) {
    const firstDestArcId = firstDestBySource[sourceArcId]!;
    const destArcEnd =
      sourceArcId + 1 < firstDestBySource.length
        ? firstDestBySource[sourceArcId + 1]!
        : after.nn.length;
    let sourceVertexId = before.ii[sourceArcId]!;
    const sourceVertexEnd = sourceVertexId + before.nn[sourceArcId]!;

    for (let destArcId = firstDestArcId; destArcId < destArcEnd; destArcId++) {
      const destStart = after.ii[destArcId]!;
      const destLength = after.nn[destArcId]!;
      for (let offset = 0; offset < destLength; offset++) {
        if (destArcId > firstDestArcId && offset === 0) continue;
        const destVertexId = destStart + offset;
        if (
          sourceVertexId < sourceVertexEnd &&
          after.xx[destVertexId] === before.xx[sourceVertexId] &&
          after.yy[destVertexId] === before.yy[sourceVertexId]
        ) {
          thresholds[destVertexId] = before.zz[sourceVertexId]!;
          sourceVertexId++;
        }
      }
    }

    if (sourceVertexId !== sourceVertexEnd) {
      throw new Error('insertCutPoints: could not preserve simplification thresholds');
    }
  }

  arcs.setThresholds!(thresholds);
  arcs.setRetainedInterval?.(retainedInterval);
}

export class DefaultMapshaperAdapter implements MapshaperAdapter {
  snapVertices(vertexIds: number[], to: [number, number], arcs: ArcCollection): void {
    mapshaper.internal.snapVerticesToPoint(vertexIds, to, arcs);
  }

  insertVertex(arcs: ArcCollection, vertexIndex: number, point: [number, number]): void {
    mapshaper.internal.insertVertex(arcs, vertexIndex, point);
  }

  deleteVertex(arcs: ArcCollection, vertexIndex: number): void {
    mapshaper.internal.deleteVertex(arcs, vertexIndex);
  }

  appendEmptyArc(arcs: ArcCollection): void {
    const retainedInterval = arcs.getRetainedInterval?.();
    mapshaper.internal.appendEmptyArc(arcs);
    if (retainedInterval !== undefined) arcs.setRetainedInterval?.(retainedInterval);
  }

  appendVertex(arcs: ArcCollection, point: [number, number]): void {
    const retainedInterval = arcs.getRetainedInterval?.();
    mapshaper.internal.appendVertex(arcs, point);
    if (retainedInterval !== undefined) arcs.setRetainedInterval?.(retainedInterval);
  }

  appendArc(arcs: ArcCollection, points: readonly (readonly [number, number])[]): number {
    const xx = new Float64Array(points.length);
    const yy = new Float64Array(points.length);
    for (let index = 0; index < points.length; index++) {
      xx[index] = points[index]![0];
      yy[index] = points[index]![1];
    }
    return this.appendArcs(arcs, [{ xx, yy }]);
  }
  appendArcs(arcs: ArcCollection, arcsToAppend: AppendedArc[]): number {
    const firstArcId = arcs.size();
    for (let index = 0; index < arcsToAppend.length; index++) {
      const arc = arcsToAppend[index]!;
      if (arc.yy.length !== arc.xx.length || (arc.zz && arc.zz.length !== arc.xx.length)) {
        throw new Error(
          `appendArcs: arc at index ${index} has mismatched buffer lengths (xx=${arc.xx.length}, yy=${arc.yy.length}, zz=${arc.zz?.length ?? 'none'})`,
        );
      }
    }
    if (arcsToAppend.length === 0) return firstArcId;
    if (typeof arcs.getVertexData !== 'function' || typeof arcs.updateVertexData !== 'function') {
      throw new TypeError(
        'appendArcs: arc collection must provide getVertexData and updateVertexData',
      );
    }
    const data = arcs.getVertexData();
    const { xx, yy, zz, nn } = data;
    let extraPoints = 0;
    for (const arc of arcsToAppend) extraPoints += arc.xx.length;

    const newXx = new Float64Array(xx.length + extraPoints);
    const newYy = new Float64Array(yy.length + extraPoints);
    newXx.set(xx);
    newYy.set(yy);

    const flat = arcs.isFlat?.() ?? zz === null;
    let newZz: Float64Array | null = null;
    if (!flat) {
      newZz = new Float64Array(xx.length + extraPoints).fill(Infinity);
      if (zz) newZz.set(zz);
    }

    let cursor = xx.length;
    for (const arc of arcsToAppend) {
      newXx.set(arc.xx, cursor);
      newYy.set(arc.yy, cursor);
      if (newZz && arc.zz) newZz.set(arc.zz, cursor);
      cursor += arc.xx.length;
    }

    const newNn = new Int32Array(nn.length + arcsToAppend.length);
    newNn.set(nn);
    for (let i = 0; i < arcsToAppend.length; i++) {
      newNn[nn.length + i] = arcsToAppend[i]!.xx.length;
    }

    const retained = arcs.getRetainedInterval?.() ?? 0;
    arcs.updateVertexData(newNn, newXx, newYy, newZz);
    arcs.setRetainedInterval?.(retained);
    return firstArcId;
  }

  createArcCollection(arcsToAppend: AppendedArc[]): ArcCollection {
    return createStandaloneArcCollection(arcsToAppend);
  }

  truncateArcs(arcs: ArcCollection, targetArcCount: number): void {
    if (typeof arcs.getVertexData !== 'function') {
      throw new TypeError('truncateArcs: arc collection must provide getVertexData');
    }
    const data = arcs.getVertexData();
    const { xx, yy, zz, nn } = data;
    if (nn.length === targetArcCount) return;
    if (targetArcCount > nn.length) {
      throw new Error(
        `truncateArcs: target ${targetArcCount} exceeds current arc count ${nn.length}`,
      );
    }
    if (typeof arcs.updateVertexData !== 'function') {
      throw new TypeError('truncateArcs: arc collection must provide updateVertexData');
    }
    let keptPoints = 0;
    for (let i = 0; i < targetArcCount; i++) keptPoints += nn[i]!;
    const newNn = new Int32Array(targetArcCount);
    newNn.set(nn.subarray(0, targetArcCount));
    const retained = arcs.getRetainedInterval?.() ?? 0;
    arcs.updateVertexData(
      newNn,
      new Float64Array(xx.subarray(0, keptPoints)),
      new Float64Array(yy.subarray(0, keptPoints)),
      zz ? new Float64Array(zz.subarray(0, keptPoints)) : null,
    );
    arcs.setRetainedInterval?.(retained);
  }

  deleteLastArc(arcs: ArcCollection): void {
    this.truncateArcs(arcs, arcs.size() - 1);
  }

  findNearestVertices(point: [number, number], shape: number[][], arcs: ArcCollection): number[] {
    return mapshaper.internal.findNearestVertices(point, shape, arcs);
  }

  findArcIdFromVertexId(vertexId: number, ii: Int32Array | Uint32Array): number {
    return mapshaper.internal.findArcIdFromVertexId(vertexId, ii);
  }

  forEachSegmentInShape(
    shape: number[][],
    arcs: ArcCollection,
    cb: (i: number, j: number, xx: Float64Array, yy: Float64Array) => void,
  ): void {
    mapshaper.internal.forEachSegmentInShape(shape, arcs, cb);
  }

  findClosestPointOnSeg(
    px: number,
    py: number,
    ax: number,
    ay: number,
    bx: number,
    by: number,
    snapArg: number,
  ): [number, number] {
    return mapshaper.internal.findClosestPointOnSeg(px, py, ax, ay, bx, by, snapArg);
  }

  insertCutPoints(dataset: MapshaperDataset, points: ArcCutPoint[]): void {
    const arcs = dataset.arcs!;
    const before = arcs.getVertexData!();
    const retainedInterval = arcs.getRetainedInterval?.() ?? 0;
    const map = mapshaper.internal.insertCutPoints(points, arcs) as ArrayLike<number>;
    restoreCutPointThresholds(arcs, before, map, retainedInterval);
    mapshaper.internal.remapDividedArcs(dataset, map);
  }

  buildPolygonMosaic(arcs: ArcCollection, arcIds: ReadonlySet<number>): PathShape[] {
    const nodes = new mapshaper.internal.NodeCollection(arcs);
    nodes.setArcFilter((id: number) => arcIds.has(id < 0 ? ~id : id));
    return mapshaper.internal
      .buildPolygonMosaic(nodes)
      .mosaic.map((shape: number[][]) => shape.map((part) => part.slice()));
  }

  splitSelfIntersectingPolygonRings(dataset: MapshaperDataset): void {
    const arcs = dataset.arcs;
    if (!arcs) return;
    const split = mapshaper.internal.getSelfIntersectionSplitter(
      new mapshaper.internal.NodeCollection(arcs),
    );
    const area = (ring: number[]) => mapshaper.geom.getShapeArea([ring], arcs);
    const isContained = (ring: number[], container: number[]) => {
      const anchor = mapshaper.internal.findAnchorPoint([ring], arcs);
      return (
        anchor !== null && mapshaper.geom.testPointInPolygon(anchor.x, anchor.y, [container], arcs)
      );
    };
    const vertexData = arcs.getVertexData!();
    const endpointKey = (signedArcId: number, start: boolean) => {
      const arcId = signedArcId < 0 ? ~signedArcId : signedArcId;
      const offset = vertexData.ii[arcId]!;
      const count = vertexData.nn[arcId]!;
      const forward = signedArcId >= 0;
      const vertex = start === forward ? offset : offset + count - 1;
      return `${vertexData.xx[vertex]},${vertexData.yy[vertex]}`;
    };
    const revisitsNode = (ring: number[]) => {
      if (ring.length === 0) return false;
      const first = endpointKey(ring[0]!, true);
      const seen = new Set<string>([first]);
      for (let index = 0; index < ring.length; index++) {
        const key = endpointKey(ring[index]!, false);
        if (index === ring.length - 1 && key === first) continue;
        if (seen.has(key)) return true;
        seen.add(key);
      }
      return false;
    };
    for (const layer of dataset.layers) {
      if (layer.geometry_type !== 'polygon' || !layer.shapes) continue;
      for (const rawShape of layer.shapes) {
        if (!rawShape) continue;
        const shape = rawShape as PathShape;
        const normalized: PathShape = [];
        for (const original of shape) {
          if (!revisitsNode(original)) {
            normalized.push(original);
            continue;
          }
          const originalSign = Math.sign(area(original));
          const parts = split(original.slice()).map((ring) => ({
            ring,
            area: area(ring),
            nested: false,
          }));
          if (
            parts.length <= 1 ||
            parts.some((part) => part.area === 0) ||
            parts.every((part) => Math.sign(part.area) !== originalSign)
          ) {
            normalized.push(original);
            continue;
          }
          const main = parts.filter((part) => Math.sign(part.area) === originalSign);
          for (const part of parts) {
            if (Math.sign(part.area) === originalSign) continue;
            if (main.some((container) => isContained(part.ring, container.ring))) {
              part.nested = true;
              continue;
            }
            part.ring.reverse();
            for (let index = 0; index < part.ring.length; index++) {
              part.ring[index] = ~part.ring[index]!;
            }
            part.area = -part.area;
          }
          parts.sort(
            (left, right) =>
              Number(left.nested) - Number(right.nested) ||
              Math.abs(right.area) - Math.abs(left.area),
          );
          for (const part of parts) normalized.push(part.ring);
        }
        shape.length = 0;
        for (const ring of normalized) shape.push(ring);
      }
    }
  }

  getShapeArea(shape: PathShape, arcs: ArcCollection): number {
    return mapshaper.geom.getShapeArea(shape, arcs);
  }

  getShapePerimeter(shape: PathShape, arcs: ArcCollection): number {
    return mapshaper.geom.getShapePerimeter(shape, arcs);
  }

  getShapeAnchor(shape: PathShape, arcs: ArcCollection): [number, number] | null {
    const anchor = mapshaper.internal.findAnchorPoint(shape, arcs);
    return anchor ? [anchor.x, anchor.y] : null;
  }

  cleanArcReferences(dataset: MapshaperDataset): void {
    const arcs = dataset.arcs;
    if (!arcs?.deleteArcs) return;

    const paths: PathShape[] = [];
    const used = new Uint8Array(arcs.size());
    for (const layer of dataset.layers) {
      if (layer.geometry_type !== 'polygon' && layer.geometry_type !== 'polyline') continue;
      for (const shape of layer.shapes ?? []) {
        if (!shape) continue;
        const path = shape as PathShape;
        paths.push(path);
        for (const part of path) {
          for (const arcId of part) used[absArcId(arcId)] = 1;
        }
      }
    }

    const map = arcs.deleteArcs((arcId) => used[arcId] === 1);
    if (arcs.size() === map.length) return;
    for (const path of paths) {
      for (const part of path) {
        for (let i = 0; i < part.length; i++) {
          const arcId = part[i]!;
          const remapped = map[absArcId(arcId)]!;
          part[i] = arcId < 0 ? ~remapped : remapped;
        }
      }
    }
  }

  addIntersectionCuts(
    dataset: MapshaperDataset,
    opts?: {
      snap_interval?: number;
      no_snap?: boolean;
      rebuild_topology?: boolean;
    },
  ): void {
    mapshaper.internal.addIntersectionCuts(dataset, opts);
  }

  findSegmentIntersections(
    arcs: ArcCollection,
    opts?: { tolerance?: number },
  ): SegmentIntersection[] {
    return mapshaper.internal.findSegmentIntersections(arcs, opts);
  }

  getIntersectionLayer(
    intersections: SegmentIntersection[],
    target: MapshaperLayer,
    arcs: ArcCollection,
  ): MapshaperLayer {
    return mapshaper.internal.getIntersectionLayer(intersections, target, arcs);
  }

  getAvgSegment(arcs: ArcCollection): number {
    return mapshaper.internal.getAvgSegment(arcs);
  }

  simplifyArcsFast(arcs: ArcCollection, segLength: number): ArcCollection {
    return mapshaper.internal.simplifyArcsFast(arcs, segLength);
  }

  distance2D(ax: number, ay: number, bx: number, by: number): number {
    return mapshaper.geom.distance2D(ax, ay, bx, by);
  }

  getPointToShapeInfo(
    x: number,
    y: number,
    shape: number[][],
    arcs: ArcCollection,
  ): PointToShapeInfo {
    return mapshaper.geom.getPointToShapeInfo(x, y, shape, arcs);
  }

  testPointInPolygon(x: number, y: number, shape: number[][], arcs: ArcCollection): boolean {
    return mapshaper.geom.testPointInPolygon(x, y, shape, arcs);
  }

  createPathImporter(opts?: Record<string, unknown>): PathImporterHandle {
    return new mapshaper.internal.PathImporter(opts ?? {});
  }

  cleanPathsAfterImport(dataset: MapshaperDataset, opts?: Record<string, unknown>): void {
    mapshaper.internal.cleanPathsAfterImport(dataset, opts ?? {});
  }

  buildTopology(dataset: MapshaperDataset): void {
    mapshaper.internal.buildTopology(dataset);
  }

  createDataTable(records: Array<Record<string, unknown>>): DataTable {
    return new mapshaper.internal.DataTable(records);
  }

  exportPathData(
    shape: number[][] | null,
    arcs: ArcCollection,
    type: 'polygon' | 'polyline',
  ): ExportedPathData {
    return mapshaper.internal.exportPathData(shape, arcs, type);
  }

  testPointInRing(x: number, y: number, ids: number[], arcs: ArcCollection): number {
    return mapshaper.geom.testPointInRing(x, y, ids, arcs);
  }

  layerHasGeometry(layer: MapshaperLayer): boolean {
    return mapshaper.internal.layerHasGeometry(layer);
  }

  getLayerBounds(layer: MapshaperLayer, arcs?: ArcCollection): MapshaperBBox {
    const bb = mapshaper.internal.getLayerBounds(layer, arcs);
    if (!bb) return { xmin: NaN, ymin: NaN, xmax: NaN, ymax: NaN };
    return { xmin: bb.xmin, ymin: bb.ymin, xmax: bb.xmax, ymax: bb.ymax };
  }

  getDatasetBounds(dataset: MapshaperDataset): MapshaperBBox {
    const bb = mapshaper.internal.getDatasetBounds(dataset);
    return { xmin: bb.xmin, ymin: bb.ymin, xmax: bb.xmax, ymax: bb.ymax };
  }

  exportDatasetsToPack(
    datasets: MapshaperDataset[],
    opts?: { compact?: boolean },
  ): Promise<PackedSession> {
    return exportDatasetSession(mapshaper.internal, datasets, opts);
  }

  restoreSessionData(packed: PackedSession): Promise<{ datasets: MapshaperDataset[] }> {
    return restoreDatasetSession(mapshaper.internal, packed);
  }

  pack(obj: PackedSession): Uint8Array {
    return mapshaper.internal.pack(obj as { [k: string]: unknown; datasets: unknown[] });
  }

  unpackSessionData(bytes: Uint8Array): Promise<PackedSession> {
    prepareBrowserEpsgAliases();
    return mapshaper.internal.unpackSessionData(bytes);
  }

  exportPackedDatasets(
    datasets: MapshaperDataset[],
    opts?: { compact?: boolean },
  ): Promise<ExportedFile[]> {
    return mapshaper.internal.exportPackedDatasets(datasets, opts ?? {});
  }

  exportFileContent(
    dataset: MapshaperDataset,
    opts: { format: string; no_quantization?: boolean },
  ): ExportedFile[] {
    prepareBrowserEpsgAliases();
    return mapshaper.internal.exportFileContent(dataset, opts);
  }

  copyDataset(dataset: MapshaperDataset): MapshaperDataset {
    // Native copyLayer calls table.clone(). External table providers may only expose readers.
    const layers = dataset.layers.map((layer) => {
      const table = layer.data;
      if (!table || ('clone' in table && typeof table.clone === 'function')) return layer;
      const rows = readDataTableRows(table, layer.shapes?.length ?? 0);
      return { ...layer, data: new mapshaper.internal.DataTable(rows) };
    });
    const result = mapshaper.internal.copyDataset({ ...dataset, layers } as MapshaperDataset);
    result.layers.forEach((layer, i) => {
      const source = dataset.layers[i].data;
      if (source && layer.data && !layer.fields) copyTableFieldOrder(source, layer.data);
      bindLayerFields(layer);
    });
    return result;
  }

  async prepareReprojectDataset(
    dataset: MapshaperDataset,
    targetCrs: string,
    assertCurrent: () => void,
  ): Promise<MapshaperDataset | null> {
    const data = dataset.arcs?.getVertexData?.();
    const size =
      data?.xx.length ?? dataset.layers.reduce((n, layer) => n + (layer.shapes?.length ?? 0), 0);
    if (size < 100_000) return null;
    const projectionApi = mapshaper.internal as unknown as MapshaperProjectionInternals;
    const source = projectionApi.getDatasetCRS(dataset);
    const destination = parseMapshaperCrs(targetCrs);
    // Geographic inputs can require whole-topology clipping/cutting. Keep that
    // algorithm intact; projected inputs bypass preProjectionClip in mapshaper.
    if (
      !source ||
      projectionApi.isLatLngCRS(source) ||
      projectionApi.crsAreEqual(source, destination)
    )
      return null;
    const project = projectionApi.getProjTransform2(source, destination);
    let slice = 0,
      work = 0;
    const yieldSlice = async () => {
      await yieldToHost({ timerTurn: slice === 0 });
      assertCurrent();
      slice = performance.now();
    };
    await yieldSlice();
    const result: MapshaperDataset<DataTableRow> = {
      ...dataset,
      info: { ...dataset.info, crs: destination },
      layers: [],
    };
    for (const layer of dataset.layers) {
      const copy: MapshaperLayer<DataTableRow> = { ...layer, shapes: layer.shapes ? [] : null };
      if (layer.fields) copy.fields = layer.fields.map((field) => ({ ...field }));
      if (layer.shapes) {
        for (const shape of layer.shapes) {
          let copied: number[][] | null = null;
          if (shape) {
            copied = [];
            for (const part of shape as number[][]) {
              if (layer.geometry_type === 'point') {
                const point = project(part[0], part[1]);
                if (point) copied.push(point);
              } else {
                const path: number[] = [];
                for (const id of part) {
                  path.push(id);
                  if ((++work & 4095) === 0 && performance.now() - slice >= 8) await yieldSlice();
                }
                copied.push(path);
              }
              if ((++work & 4095) === 0 && performance.now() - slice >= 8) await yieldSlice();
            }
            if (layer.geometry_type === 'point' && copied.length === 0) copied = null;
          }
          copy.shapes!.push(copied);
          if ((++work & 4095) === 0 && performance.now() - slice >= 8) await yieldSlice();
        }
      }
      if (layer.data) {
        const table: DataTable<DataTableRow> = layer.data;
        const sourceRows = table.getRecords?.();
        const records = new Array<DataTableRow>(
          sourceRows?.length ?? table.size?.() ?? layer.shapes?.length ?? 0,
        );
        let hasMissing = false;
        for (let id = 0; id < records.length; id++) {
          const row = sourceRows ? sourceRows[id] : table.getRecordAt?.(id);
          if (row != null) {
            records[id] = projectionApi.copyRecord(row);
          } else {
            hasMissing = true;
            if (!sourceRows || Object.hasOwn(sourceRows, id)) records[id] = row;
          }
          if ((++work & 1023) === 0 && performance.now() - slice >= 8) await yieldSlice();
        }
        copy.data = hasMissing
          ? new mapshaper.internal.DataTable(records)
          : this.createDataTable(records as Record<string, unknown>[]);
        if (!copy.fields) copyTableFieldOrder(table, copy.data);
      }
      bindLayerFields(copy);
      result.layers.push(copy);
    }
    if (data) {
      // Write directly to typed storage. An invalid vertex removes its arc,
      // retaining the empty arc's id, exactly as mapshaper's projectArcs2 does.
      const nn = new Uint32Array(data.nn.length);
      const xx = new Float64Array(data.xx.length),
        yy = new Float64Array(data.yy.length);
      let out = 0;
      for (let arc = 0; arc < nn.length; arc++) {
        const start = out;
        let valid = true;
        for (let i = data.ii[arc], end = i + data.nn[arc]; i < end; i++) {
          const p = project(data.xx[i], data.yy[i]);
          if (!p) {
            valid = false;
            break;
          }
          xx[out] = p[0];
          yy[out++] = p[1];
          if ((++work & 1023) === 0 && performance.now() - slice >= 8) await yieldSlice();
        }
        if (!valid || out - start === 1) out = start;
        nn[arc] = out - start;
        if ((++work & 1023) === 0 && performance.now() - slice >= 8) await yieldSlice();
      }
      await yieldSlice();
      result.arcs = restoreTransferredArcs({
        nn,
        xx: xx.subarray(0, out),
        yy: yy.subarray(0, out),
      });
    }
    assertCurrent();
    // The adapter exposes Mapshaper's legacy row view.
    return result as MapshaperDataset;
  }

  runImport(cmd: string, inputFiles: RunnerInputFiles): Promise<MapshaperDataset> {
    const commands = mapshaper.internal.parseCommands(cmd);
    if (commands.length > 0 && commands[0].name === 'i') {
      commands[0].options.input = inputFiles;
    }
    return runParsedCommands(
      mapshaper.internal,
      commands,
      new mapshaper.internal.Job(),
      'No layers found in dataset',
    );
  }

  runOnDataset(
    cmd: string,
    dataset: MapshaperDataset,
    inputFiles?: RunnerInputFiles,
  ): Promise<MapshaperDataset> {
    return this.runOnDatasetParsed(mapshaper.internal.parseCommands(cmd), dataset, inputFiles);
  }

  runOnDatasetParsed(
    commands: ParsedCommand[],
    dataset: MapshaperDataset,
    inputFiles?: RunnerInputFiles,
  ): Promise<MapshaperDataset> {
    prepareBrowserEpsgAliases();
    return runDatasetCommands(mapshaper.internal, dataset, commands, inputFiles, (records) =>
      this.createDataTable(records),
    );
  }
}

export function trimMapshaperQuotes(value: string): string {
  return mapshaper.utils.trimQuotes(value);
}

function allRowsPresent(rows: DataTableRow[]): rows is Record<string, unknown>[] {
  return !rows.includes(null) && !rows.includes(undefined);
}

export function createTableFromRows(
  adapter: MapshaperAdapter,
  rows: DataTableRow[],
): DataTable<DataTableRow> {
  return allRowsPresent(rows)
    ? adapter.createDataTable(rows)
    : new mapshaper.internal.DataTable(rows);
}

registerNativeTableRecordStorage((table) => {
  const prototype = mapshaper.internal.DataTable.prototype as DataTable<DataTableRow>;
  // The native indexed reader calls this.getRecords(). Lazy DBF stores its own size reader.
  return (
    table.getRecordAt === prototype.getRecordAt &&
    (table.size === prototype.size || table instanceof mapshaper.internal.ShapefileTable)
  );
});

let _default: MapshaperAdapter | null = null;

/**
 * Process-wide singleton adapter. Constructed lazily on first access so
 * importing this module doesn't pay the mapshaper bundle cost up-front for
 * call sites that inject their own adapter explicitly.
 */
export function getDefaultMapshaperAdapter(): MapshaperAdapter {
  return _default ?? (_default = new DefaultMapshaperAdapter());
}

/**
 * Swap the process-wide adapter — tests use this to inject a mock that
 * records calls without invoking the real mapshaper bundle. Pass `null` to
 * reset to the lazy-default behaviour.
 */
export function setDefaultMapshaperAdapter(adapter: MapshaperAdapter | null): void {
  _default = adapter;
}

export function createStreamingGeoJSONParser(): {
  parseObject(value: unknown): void;
  done(): MapshaperDataset;
} {
  const internal = mapshaper.internal as unknown as {
    GeoJSONParser: new (
      options: Record<string, unknown>,
    ) => {
      parseObject(value: unknown): void;
      done(): MapshaperDataset;
    };
  };
  return new internal.GeoJSONParser({});
}

export function restoreTransferredArcs(
  data: Pick<ArcVertexData, 'nn' | 'xx' | 'yy'>,
): ArcCollection {
  const internals = mapshaper.internal as unknown as {
    ArcCollection: new (
      nn: Int32Array | Uint32Array,
      xx: Float64Array,
      yy: Float64Array,
    ) => ArcCollection;
  };
  return new internals.ArcCollection(data.nn, data.xx, data.yy);
}

export function prepareDisplayLod(
  arcs: ArcCollection,
  signal: AbortSignal,
): ReturnType<typeof buildDisplayLod> {
  return buildDisplayLod(arcs, signal, restoreTransferredArcs);
}

export const {
  /**
   * Resolve a canonical CRS identifier (typically `EPSG:NNNN` or a passthrough
   * label) for a mapshaper dataset.
   *
   * Lookup order, first hit wins:
   *
   *   1. `info.crs_string` — normalised via {@link normalizeCrsString}.
   *   2. `info.prj` (raw WKT) — `AUTHORITY["EPSG", "..."]` clause first;
   *      then Web-Mercator / WGS84 datum heuristics.
   *   3. `info.crs` (mapshaper's parsed Proj4 descriptor) —
   *      `is_latlong` ⇒ EPSG:4326; spheroid `merc` + `a=6378137` ⇒ EPSG:3857.
   *   4. 'unknown' for an explicitly unknown CRS, otherwise {@link DEFAULT_CRS}.
   *
   * @function
   */
  resolveDatasetCRS,
  resolveDatasetCRSMetadata,
  /**
   * Map a free-text CRS label (`'wgs84'`, `'webmercator'`, `'epsg:4326'`, …)
   * onto a canonical `EPSG:NNNN` string when possible. Inputs that look like
   * EPSG codes are upper-cased; anything else (proj4 strings, named aliases
   * mapshaper understands directly) passes through unchanged so case-sensitive
   * tokens like `+proj=utm` survive.
   *
   * This is the inbound direction of the boundary translation: external/raw
   * metadata → canonical EPSG. Use `normalizeProjectCrs` for the outbound
   * direction before handing CRS labels to mapshaper's `-proj`.
   *
   * @function
   */
  normalizeCrsString,
  normalizeProjectCrs,
  normalizeProjectCrsMetadata,
  isGeographicCrsString,
  isGeographicCrs,
  resolveProjectCrs,
  projectCrsEqual,
  resolveProjectCrsDefinition,
  resolveShapefilePrj,
  /**
   * Heuristic-extract a CRS identifier from a raw WKT `.prj` body.
   * Returns `null` when nothing matches; callers fall through to the next
   * resolver stage.
   *
   * Recognised:
   *   - A top-level EPSG authority → `EPSG:<code>`.
   *   - Web-Mercator name fragments → `EPSG:3857`.
   *   - WGS_1984 datum + GEOGCS top-level → `EPSG:4326`.
   *   - Other supported WKT definitions → Proj.4.
   *
   * @function
   */
  inferFromPrj,
} = /* @__PURE__ */ createCrsResolver({
  proj4FromWkt1,
  proj4FromWkt2,
  wkt1FromProj4,
  resolveCrsSignature: resolveMapshaperCrsSignature,
  crsEqual: mapshaperCrsEqual,
});
