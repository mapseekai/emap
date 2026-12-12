import type { FormatRegistryContract } from './format-registry';
import type { EventListener } from '../../shared/events';
import type {
  ArcCollection,
  DataTableRow,
  MapshaperDataset,
  MapshaperLayer,
  ReadonlyArcCollection,
  ReadonlyMapshaperDataset,
  ReadonlyMapshaperLayer,
} from '../../shared/types/mapshaper-types';
import type { Bounds } from '../geo/bounds';

export interface Source {
  id: string;
  type: 'topology' | 'geojson';
  getExtent(): Bounds;
  on<T = Record<string, unknown>>(type: string, listener: EventListener<T>): this;
  once<T = Record<string, unknown>>(type: string, listener: EventListener<T>): this;
  off<T = Record<string, unknown>>(type: string, listener: EventListener<T>): this;
  fire<T = Record<string, unknown>>(type: string, data?: T): this;
}

/**
 * File formats emap can serialize a dataset to. KML is import-only.
 * `geoparquet` and `geoarrow` require the codecs from `@mapseekai/emap/arrow`
 * in the registry the source uses. `flatgeobuf` requires a registered format
 * plugin. See {@link TopologySource.export}.
 */
export type ExportFormat =
  | 'geojson'
  | 'topojson'
  | 'shapefile'
  | 'msx'
  | 'geoparquet'
  | 'geoarrow'
  | 'flatgeobuf'
  | (string & {});

/** Options for {@link TopologySource.export}. */
export interface ExportOptions {
  format: ExportFormat;
  /**
   * Opt into lossy automatic coordinate quantization for TopoJSON.
   * Defaults to false: preserve coordinates during storage and roundtrips.
   * Ignored for other formats.
   */
  quantization?: boolean;
  /**
   * Geometry encoding for `geoparquet` / `geoarrow` output.
   * Defaults: `'wkb'` for geoparquet (max interop — DuckDB, GeoPandas, GDAL),
   * `'native'` (GeoArrow nested coordinate arrays) for geoarrow.
   */
  encoding?: 'wkb' | 'native';
  /**
   * Layer to export for single-layer formats (`geoparquet` / `geoarrow`).
   * Index or layer name; defaults to layer 0.
   */
  layer?: number | string;
}

/**
 * Use `ITopologySource<DataTableRow>` to include null and undefined in the types of attribute rows.
 */
export interface TopologySource<Row extends DataTableRow = Record<string, unknown>> extends Source {
  type: 'topology';
  /** Query-only view of the source's live arc collection. */
  getArcs(): ReadonlyArcCollection | undefined;
  /** Deep read-only view of the source's live layers. */
  getLayers(): readonly ReadonlyMapshaperLayer<Row>[];
  /**
   * Returns a zero-copy, deep read-only TypeScript view of the live dataset.
   *
   * The view intentionally omits mutating ArcCollection methods and marks
   * nested layers, shapes, records and metadata as read-only. Route changes
   * through `Emap.ops.*`, `Emap.editSession.*` or an `EditCommand` so render
   * caches, selection and history stay synchronized.
   *
   * This is a compile-time boundary, not a runtime clone: JavaScript, `any`
   * and explicit type assertions can still bypass it.
   */
  getDataset(): ReadonlyMapshaperDataset<Row> | undefined;
  /**
   * Serialize the current in-memory dataset to a browser `Blob`.
   *
   * Captures full-detail committed geometry when export starts and preserves the
   * live render interval. An active vertex or feature transform preview is cancelled.
   * Data attributes must be snapshot-compatible. Opaque application handles and callbacks
   * cause export to reject before a formatter receives the dataset.
   *
   * To export `geoparquet` or `geoarrow`, use `@mapseekai/emap/arrow`.
   * For a standalone source, call `registerArrowFormats(formats)` and pass
   * that registry to the constructor as `{ formats }`. An attached source uses
   * `map.formats`. Mount `arrowFormatsPlugin` on that map or call
   * `registerArrowFormats(map.formats)`.
   * See the {@link https://github.com/mapseekai/emap#arrow-and-geoparquet | Arrow setup example}.
   *
   * Supported `format` values:
   *
   * - `geojson` — single-file `application/geo+json`
   * - `topojson` — single-file `application/json`
   * - `shapefile` — `.shp`, `.shx`, `.dbf`, and optional `.prj` files packed
   *   into one `application/zip` Blob
   * - `msx` — compact mapshaper snapshot as `application/octet-stream`
   * - `geoparquet` — `application/vnd.apache.parquet`
   * - `geoarrow` — `application/vnd.apache.arrow.file`
   * - `flatgeobuf` — requires a registered FlatGeobuf format plugin; returns
   *   `application/x-flatgeobuf`
   *
   * KML is import-only and cannot be exported.
   */
  export(options: ExportOptions): Promise<Blob>;
  getCRS?(): string;
}

/**
 * Topology source contract used by owners that can atomically replace a dataset.
 *
 * @example
 * async function replace(source: ReplaceableTopologySource, dataset: MapshaperDataset) {
 *   await source.replaceDataset(dataset);
 * }
 */
export interface ReplaceableTopologySource<Row extends DataTableRow = Record<string, unknown>>
  extends TopologySource<Row> {
  replaceDataset(dataset: MapshaperDataset<Row>): Promise<void>;
}

/** A normalized dataset with a guard to call immediately before committing it. */
export interface NormalizedDatasetCommit {
  dataset: MapshaperDataset;
  assertCommittable(): void;
}

/** Pre-commit dataset normalization hook installed by the owning workspace. */
export type DatasetNormalizer = (
  dataset: MapshaperDataset,
) => Promise<MapshaperDataset | NormalizedDatasetCommit>;

/** Capabilities a custom source supplies when a workspace adopts it for editing. */
export interface EditableTopologySource extends ReplaceableTopologySource {
  /** Bind the workspace's formats and return a callback that releases them. */
  bindFormatRegistry?(formats: FormatRegistryContract): () => void;
  /** Return `null` to render directly from the source arcs. */
  getDisplayArcs(): {
    getScaledArcs(unitsPerPixel: number, pixelTolerance?: number): ArcCollection;
  } | null;
  refreshDisplayArcs(): void;
  markDisplayArcsDirty?(): void;
  replaceDataset(dataset: MapshaperDataset<DataTableRow>): Promise<void>;
  setDataset(dataset: MapshaperDataset, notify?: boolean): void;
  /** Normalize a proposed dataset before exposing it to readers. */
  setDatasetNormalizer(normalizer: DatasetNormalizer | null): void;
  /** Use the workspace's authoritative CRS while attached. */
  setManagedCRS(getCrs: (() => string) | null): void;
  getSimplifyFloor(): number;
  prepareReproject(targetCrs: string, targetCrsMetadata?: string): Promise<MapshaperDataset>;
  prepareReprojectDataset(
    dataset: MapshaperDataset,
    targetCrs: string,
    targetCrsMetadata?: string,
  ): Promise<MapshaperDataset>;
}

export interface MutableTopologySource extends EditableTopologySource {
  getArcs(): ArcCollection | undefined;
  getLayers(): MapshaperLayer[];
  getDataset(): MapshaperDataset | undefined;
}

export function isMutableTopologySource(source: TopologySource): source is MutableTopologySource {
  return (
    'getDisplayArcs' in source &&
    typeof source.getDisplayArcs === 'function' &&
    'refreshDisplayArcs' in source &&
    typeof source.refreshDisplayArcs === 'function' &&
    'setDataset' in source &&
    typeof source.setDataset === 'function' &&
    'replaceDataset' in source &&
    typeof source.replaceDataset === 'function' &&
    'setDatasetNormalizer' in source &&
    typeof source.setDatasetNormalizer === 'function' &&
    'getSimplifyFloor' in source &&
    typeof source.getSimplifyFloor === 'function' &&
    'prepareReproject' in source &&
    typeof source.prepareReproject === 'function' &&
    'prepareReprojectDataset' in source &&
    typeof source.prepareReprojectDataset === 'function' &&
    'setManagedCRS' in source &&
    typeof source.setManagedCRS === 'function'
  );
}

export function asMutableTopologySource(source: TopologySource): MutableTopologySource {
  return source as MutableTopologySource;
}
