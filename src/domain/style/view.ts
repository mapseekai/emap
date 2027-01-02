import type { FeatureRef, PickResult } from '../data/references';
import type { XY } from '../data/dataset';
import type { CRS } from '../geo/crs/crs';
import type { CameraState } from '../snapshots/map';
import type { LayerSpecification } from './specification';

export type Extent = readonly [number, number, number, number];
export type Renderer = 'canvas2d' | 'webgl2' | 'webgpu';
/** Vertex counts after map-local detail selection and before screen-path deduplication. */
export interface GeometryStats {
  readonly original: number;
  readonly displayed: number;
  readonly threshold: number;
  readonly generation: number;
}

export interface ViewChange {
  readonly camera: CameraState;
  readonly extent: Extent;
  readonly crs: CRS;
  readonly token?: string;
}
export interface StyleChange {
  readonly layerId: string;
  readonly layer?: LayerSpecification;
  readonly token?: string;
}
export interface ToolEvent {
  readonly pixel: XY;
  readonly coordinate: XY;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly button: number;
  readonly hits: readonly PickResult[];
}
export interface Tool {
  readonly id: string;
  readonly mode?: 'navigation' | 'exclusive';
  activate?(): void;
  deactivate?(): void;
  cancel?(): void;
  pointerDown?(event: ToolEvent): boolean | void;
  pointerMove?(event: ToolEvent): void;
  pointerUp?(event: ToolEvent): void | Promise<void>;
  click?(event: ToolEvent): void;
  doubleClick?(event: ToolEvent): void;
  key?(key: string): boolean | void;
}
export interface InteractionService {
  register(tool: Tool): () => void;
  list(): readonly string[];
  active(): string | undefined;
  /** Borrows a tool until release. A later explicit choice takes precedence over restoration. */
  acquire(id: string): () => void;
  activate(id: string): void;
  enable(id: string): void;
  disable(id: string): void;
  enabled(id: string): boolean;
  cancel(): void;
}
/** Map-local paths and markers in CSS pixels. */
export interface HighlightStyle {
  readonly stroke?: string;
  readonly fill?: string;
  readonly radius?: number;
  readonly width?: number;
}

/** Independent transient emphasis. Highlighting never changes an edit selection. */
export interface HighlightService extends SelectionService {
  setStyle(style: HighlightStyle): void;
}

export interface SelectionService {
  getAll(): readonly FeatureRef[];
  set(refs: readonly FeatureRef[]): void;
  clear(): void;
  has(ref: FeatureRef): boolean;
}
/** Per-map counters. CPU submission, timestamp-query samples and completion latency are independent. */
export interface RenderStats extends Readonly<Record<string, unknown>> {
  /** LOD-enabled point layers only. Builds and hits accumulate, coordinate counts describe the latest frame. */
  readonly pointLod: {
    readonly builds: number;
    readonly cacheHits: number;
    readonly candidates: number;
    readonly submitted: number;
  };
  readonly renderer: Renderer;
  readonly frames: number;
  readonly partialFrames?: number;
  readonly projectionBuilds?: number;
  /** Queued frame, display projections, layer and symbol loads and device recovery. Excludes GPU completion. */
  readonly pending: number;
  readonly cpuSubmitMs?: number;
  readonly drawCalls?: number;
  readonly draws?: number;
  readonly uploadedBytes?: number;
  readonly pixelTextureUploadedBytes?: number;
  readonly initialBytes?: number;
  readonly rangeBytes?: number;
  readonly rangeWrites?: number;
  /** Replacements after the initial device upload. Counts accumulate within this renderer. */
  readonly reallocations?: number;
  readonly reallocationReasons?: Readonly<{
    newSlot: number;
    layout: number;
    inFlight: number;
    disabled: number;
    transient: number;
    writeFailed: number;
  }>;
  readonly residentBytes?: number;
  readonly peakResidentBytes?: number;
  /** Mesh cache entries evicted to meet this map's GPU budget after submission. */
  readonly evictions?: number;
  readonly memory?: { readonly nominalKnownGpuBytes?: number };
  readonly timestampSupported?: boolean;
  readonly gpuTimings?: readonly number[];
  readonly gpuTimingFailures?: readonly {
    readonly reason: 'disjoint' | 'read-error';
    readonly message: string;
  }[];
}

export interface RenderingService {
  readonly renderer: Renderer;
  requestRender(): void;
  stats(): RenderStats;
  enableTiming(enabled: boolean): void;
  probeCompletion(): Promise<number | undefined>;
  recoverDevice(): Promise<void>;
}
export interface Measurement {
  readonly coordinates: readonly XY[];
  readonly distance: number;
  readonly area: number;
  readonly unit: 'metres' | 'map';
}
export interface MeasureService {
  get(): Measurement;
  add(coordinate: XY): void;
  clear(): void;
  removeLast(): void;
  finish(): Measurement;
  canSave(source: string): Promise<boolean>;
  save(source: string): Promise<void>;
}
