import type { FieldSchema, GeometryType } from '../data/dataset';
import type { FeatureRef, MapLayerRef, SourceLayerRef } from '../data/references';
import type { FeatureChangeLease } from '../edit/changes';
import type { CRS } from '../geo/crs/crs';
import type { ErrorCode } from '../../shared/emap-error';

export type SourceType = 'vector' | 'table' | 'raster' | 'vector-tile' | 'raster-tile' | 'image';
export type AccessType = 'memory' | 'file' | 'url' | 'database' | 'service';
export type SourceStatus = 'idle' | 'loading' | 'ready' | 'partial' | 'unavailable' | 'error';

export interface ResourceLocator {
  readonly connectionId: string;
  readonly resourceId: string;
  readonly mode: 'linked' | 'cached';
  readonly externalRevision?: string;
}

/** Structural file contract for workers, headless hosts and browser files alike. */
export interface BinaryFile {
  readonly name?: string;
  readonly size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}
export type SourceInput = string | ArrayBuffer | Uint8Array | BinaryFile | object;
/** Bind a source to inline data or external locators. */
export type SourceInputSpec =
  | { readonly data: SourceInput; readonly resources?: never }
  | { readonly resources: readonly ResourceLocator[]; readonly data?: never };

export interface SourceOptions {
  readonly readOnly?: boolean;
  readonly name?: string;
  readonly format?: string;
  readonly access?: AccessType;
  readonly options?: Readonly<Record<string, unknown>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Native XYZ display options. TMS endpoints can also use the {-y} placeholder. */
export interface TileOptions extends Readonly<Record<string, unknown>> {
  readonly minzoom?: number;
  readonly maxzoom?: number;
  readonly tileSize?: number;
  readonly scheme?: 'xyz' | 'tms';
}

export type SourceConfig = SourceOptions &
  (
    | ({ readonly type: 'vector' | 'table'; readonly crs?: CRS } & SourceInputSpec)
    | ({ readonly type: 'raster' | 'image' } & SourceInputSpec)
    | {
        readonly type: 'vector-tile' | 'raster-tile';
        readonly tiles: readonly string[];
        readonly resources?: never;
        readonly options?: TileOptions;
      }
    | {
        readonly type: 'vector-tile' | 'raster-tile';
        readonly resources: readonly ResourceLocator[];
        readonly tiles?: never;
        readonly options?: TileOptions;
      }
  );

export interface SourceCapabilities {
  readonly read: boolean;
  readonly edit: boolean;
  readonly writeBack: boolean;
  readonly exportCopy: boolean;
  readonly refresh: boolean;
}

export interface SourceLayerSummary {
  readonly id: string;
  readonly name: string;
  readonly geometry_type: GeometryType;
  readonly featureCount: number;
}

/** A caller-bound view. Each read resolves against the current workspace generation. */
export interface Source {
  readonly id: string;
  readonly name: string;
  readonly type: SourceType;
  readonly readOnly: boolean;
  readonly config: Pick<SourceOptions, 'name' | 'format' | 'access' | 'readOnly'>;
  readonly status: SourceStatus;
  readonly capabilities: SourceCapabilities;
  getLayers(): readonly SourceLayerSummary[];
  /** Native storage extent. Empty sources and non-spatial tables return undefined. */
  getBounds(): readonly [number, number, number, number] | undefined;
  getCRS(): CRS | undefined;
}

export type SourceTarget = 'auto' | 'new' | { readonly source: string };
export interface SourceAddOptions {
  readonly sourceCrs?: CRS;
  readonly target?: SourceTarget;
  readonly preserveCrs?: boolean;
}
export type SourceEntry = SourceConfig & SourceAddOptions & { readonly id: string };
export type SourceLoadRequest =
  | { readonly entry: SourceEntry }
  | { readonly entries: readonly SourceEntry[]; readonly options?: SourceAddOptions };

export interface SourceLoadItem {
  readonly id: string;
  readonly finalCrs?: CRS;
  readonly action: 'create' | 'join' | 'register';
  readonly groupKey?: string;
  /**
   * True when confirming will reproject coordinates into finalCrs. Warn about possible
   * rounding before confirmation. Use preserveCrs for original coordinates.
   * False rules out this conversion only, without guaranteeing the source's accuracy.
   */
  readonly transform: boolean;
  readonly estimatedBytes: number;
  readonly affected: readonly string[];
}

export interface ReadySourceLoadPlan {
  readonly planId: string;
  readonly items: readonly SourceLoadItem[];
  readonly buildCount: number;
}
export type SourcePreflightResult =
  | { readonly status: 'ready'; readonly plan: ReadySourceLoadPlan }
  | {
      readonly status: 'needs-input';
      readonly requestId: string;
      readonly questions: readonly string[];
    }
  | { readonly status: 'rejected'; readonly code: ErrorCode };
export interface RemovePlan {
  readonly planId: string;
  readonly sourceId: string;
  readonly visibleReferences: readonly MapLayerRef[];
}

/** Compare with isCurrent immediately before handing asynchronous output back to the caller. */
export interface SourceVersion {
  readonly sourceId: string;
  readonly generation: string;
  readonly contentRevision: number;
}

export interface SourceService {
  /** Acquire synchronously from a commit handler before the old generation retires. */
  leaseChange(commitId: string, feature: FeatureRef): FeatureChangeLease;
  addSource(id: string, input: SourceConfig, options?: SourceAddOptions): Promise<void>;
  addSources(inputs: readonly SourceEntry[], options?: SourceAddOptions): Promise<void>;
  getSource(id: string): Source | undefined;
  getSources(): readonly Source[];
  hasSource(id: string): boolean;
  getVersion(id: string): SourceVersion;
  isCurrent(versions: SourceVersion | readonly SourceVersion[]): boolean;
  removeSource(id: string): Promise<void>;
  preflightRemoveSource(id: string): Promise<RemovePlan>;
  confirmRemoveSource(plan: RemovePlan, options: { readonly detachLayers: boolean }): Promise<void>;
  preflightSource(request: SourceLoadRequest): Promise<SourcePreflightResult>;
  /** Continue a CRS question once, retaining the captured input and original caller. */
  resumeSource(
    requestId: string,
    answer: { readonly sourceCrs: CRS },
  ): Promise<SourcePreflightResult>;
  confirmSource(plan: ReadySourceLoadPlan): Promise<void>;
  cancelPlan(planId: string): void;
  getProperties(ref: FeatureRef): Readonly<Record<string, unknown>>;
  getFields(ref: SourceLayerRef): readonly FieldSchema[];
  exportSource(
    id: string,
    options?: { readonly layer?: string; readonly format?: string },
  ): Promise<Uint8Array>;
}
