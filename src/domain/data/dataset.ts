import type { RasterBandStatistics, RasterLevel, RasterWindow } from '../raster/types';
import type { CRS } from '../geo/crs/crs';

/** Supported layer categories, including non-spatial tables. */
export type GeometryType = 'point' | 'polyline' | 'polygon' | 'table';
/** Native geometry readers currently require XY. */
export type CoordinateLayout = 'XY' | 'XYZ' | 'XYM' | 'XYZM';
/** Stable within the owning layer, independent of physical row order. */
export type FeatureId = string | number;
/** Numeric IDs must be safe integers. */
export type FeatureIdVector = readonly FeatureId[] | Uint32Array | Float64Array;
/** Signed references encode a reversed arc as the bitwise complement of its index. */
export type SignedArcId = number;
/** A position in storage coordinates. */
export type XY = [number, number];

/** Full resolution vertices and exact bounds. zz stores simplification thresholds. */
export interface ArcCollection {
  nn: Uint32Array;
  ii: Uint32Array;
  xx: Float64Array;
  yy: Float64Array;
  zz?: Float64Array;
  bb: Float64Array;
}

/** Half-open feature-to-part and part-to-directed-arc ranges. */
export interface PathShapes {
  featureOffsets: Uint32Array;
  partOffsets: Uint32Array;
  arcIds: Int32Array;
}

/** Equal consecutive offsets encode an empty geometry. */
export interface PointShapes {
  featureOffsets: Uint32Array;
  xx: Float64Array;
  yy: Float64Array;
}

/** Logical column type, independent of the source file encoding. */
export type FieldType =
  | 'boolean'
  | 'int16'
  | 'int32'
  | 'int64'
  | 'float32'
  | 'float64'
  | 'decimal'
  | 'string'
  | 'date'
  | 'time'
  | 'timestamp'
  | 'binary'
  | 'json'
  | 'unknown';
/** Retained independently of row count, including for empty tables. */
export interface FieldSchema {
  name: string;
  alias?: string;
  type: FieldType;
  nullable?: boolean;
  length?: number;
  precision?: number;
  scale?: number;
  defaultValue?: unknown;
  nativeType?: string;
  /** Detached key/value annotations on the attribute field, independent of its values. */
  metadata?: Readonly<Record<string, string>>;
  description?: string;
}

/** Native table access shared by in-memory and imported layers. */
export interface DataTable {
  size(): number;
  getRecords(): Record<string, unknown>[];
  getRecordAt(index: number): Record<string, unknown>;
  getFields(): string[];
}

/** Common identity and row-aligned attributes of a vector layer. */
export interface DataLayerBase {
  id: string;
  sourceId: string;
  name: string;
  layout: CoordinateLayout;
  data?: DataTable;
  fields?: FieldSchema[];
  featureIds: FeatureIdVector;
  metadata?: Record<string, unknown>;
}
/** The discriminator fixes the shapes layout for the entire layer. */
export type DataLayer = DataLayerBase &
  (
    | { geometry_type: 'point'; shapes: PointShapes }
    | { geometry_type: 'polygon' | 'polyline'; shapes: PathShapes }
    | { geometry_type: 'table'; shapes: null }
  );

/** Native storage metadata. An absent CRS is distinct from explicit unknown. */
export interface DatasetInfo {
  crs?: CRS;
  format?: string;
  encoding?: string;
  input_files?: string[];
  description?: string;
  metadata?: Record<string, unknown>;
}

/** The workspace exchange format excludes decoder and backend handles. */
export type Dataset = VectorDataset | RasterDataset;

/** One jointly topologized set of layers in a single storage CRS. */
export interface VectorDataset {
  readonly kind: 'vector';
  id: string;
  name: string;
  layers: DataLayer[];
  arcs?: ArcCollection;
  info: DatasetInfo;
}

/** Zero-based native sample description. Null indicates an unset sentinel. */
export interface RasterBandInfo {
  readonly index: number;
  readonly name?: string;
  readonly bits: number;
  readonly sampleFormat: number;
  readonly noData: number | null;
  readonly scale?: number;
  readonly offset?: number;
  readonly unit?: string;
  readonly statistics?: RasterBandStatistics;
}

/** Decoder handles and view styles are never part of the persistent image descriptor. */
export interface RasterDataset {
  readonly kind: 'raster';
  readonly sourceId: string;
  readonly id: string;
  readonly name: string;
  readonly info: Readonly<DatasetInfo>;
  readonly readOnly: true;
  readonly width: number;
  readonly height: number;
  readonly bounds: RasterWindow;
  readonly origin: readonly [number, number];
  readonly resolution: readonly [number, number];
  readonly transform?: readonly [number, number, number, number, number, number];
  readonly levels: readonly RasterLevel[];
  readonly bands: readonly RasterBandInfo[];
  readonly alphaBand: number | null;
  readonly palette?: readonly number[];
}
