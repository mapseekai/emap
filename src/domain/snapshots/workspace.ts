import type { ConnectionConfig } from '../connections/connection';
import type { CoordinateLayout, DatasetInfo, FieldSchema, GeometryType } from '../data/dataset';
import type { CRS } from '../geo/crs/crs';
import type { ResourceLocator, SourceType, AccessType } from '../source/config';

/** Values that can be carried in a portable manifest. */
export type JsonData =
  | null
  | boolean
  | string
  | number
  | readonly JsonData[]
  | { readonly [key: string]: JsonData };
export type AssetRef =
  | {
      readonly kind: 'asset';
      readonly path: string;
      readonly format: string;
      readonly byteLength?: number;
    }
  | { readonly kind: 'resource'; readonly locator: ResourceLocator; readonly format: string };

export interface SerializableSourceConfig {
  readonly readOnly?: boolean;
  readonly format?: string;
  readonly access?: AccessType;
  readonly crs?: CRS;
  readonly resources?: readonly ResourceLocator[];
  readonly tiles?: readonly string[];
  readonly asset?: AssetRef;
  readonly options?: Readonly<Record<string, JsonData>>;
  readonly metadata?: Readonly<Record<string, JsonData>>;
}

export interface SourceSnapshot {
  /** Native layer IDs mapped to independently decoded positions in config.resources. */
  readonly resourceByLayer?: Readonly<Record<string, number>>;
  readonly id: string;
  readonly name: string;
  readonly type: SourceType;
  readonly config: SerializableSourceConfig;
  readonly pendingWriteBack?: boolean;
  readonly origin?: import('../connections/persistence').Origin;
  readonly lineage?: readonly import('../connections/persistence').Lineage[];
}

export interface DataLayerSnapshot {
  readonly id: string;
  readonly sourceId: string;
  readonly name: string;
  readonly geometry_type: GeometryType;
  readonly layout: CoordinateLayout;
  /** Defaults use the same tagged, lossless representation as records.v1. */
  readonly fields?: readonly (Omit<FieldSchema, 'defaultValue'> & {
    readonly defaultValue?: JsonData;
  })[];
  readonly shapes?: AssetRef;
  readonly data?: AssetRef;
  readonly featureIds: AssetRef;
  readonly idHighWaterMark?: number;
  readonly metadata?: Readonly<Record<string, JsonData>>;
}

export interface VectorDatasetSnapshot {
  readonly kind: 'vector';
  readonly id: string;
  readonly name: string;
  readonly info: DatasetInfo;
  readonly layers: readonly DataLayerSnapshot[];
  readonly arcs?: AssetRef;
}

export type NoDataSnapshot =
  | { kind: 'unset' }
  | { kind: 'finite'; value: number }
  | { kind: 'nan' };

export interface RasterSnapshotMetadata {
  readonly crs: CRS;
  readonly width: number;
  readonly height: number;
  readonly bands: readonly {
    readonly noData: NoDataSnapshot;
    readonly mask?: number;
    readonly statistics?: import('../raster/types').RasterBandStatistics;
  }[];
  readonly [key: string]: unknown;
}

export interface RasterDatasetSnapshot {
  readonly kind: 'raster';
  readonly id: string;
  readonly sourceId: string;
  readonly metadata: RasterSnapshotMetadata;
  readonly asset: AssetRef;
}

export type DatasetSnapshot = VectorDatasetSnapshot | RasterDatasetSnapshot;
export type ConnectionSnapshot = ConnectionConfig;

export interface WorkspaceSnapshot {
  readonly extensions?: Readonly<Record<string, JsonData>>;
  readonly version: number;
  readonly crs?: CRS;
  readonly defaultDatasets: Readonly<Record<string, string>>;
  readonly sources: readonly SourceSnapshot[];
  readonly datasets: readonly DatasetSnapshot[];
  readonly connections?: readonly ConnectionSnapshot[];
}

/** Captures committed data without changing the history or external write baseline. */
export interface WorkspaceSnapshotService {
  capture(options?: import('../data/references').ReadOptions): Promise<WorkspaceSnapshot>;
  restore(
    snapshot: WorkspaceSnapshot,
    options?: import('../data/references').ReadOptions,
  ): Promise<void>;
}
