import type { AccessAction } from '../../domain/source/access';
import type { CancellationSignal } from '../../shared/cancellation-signal';
import type { RasterService } from '../../domain/raster/access';
import type { RasterDisplayService } from '../../domain/raster/view';
export type { RasterService, RasterReadStats } from '../../domain/raster/access';
export type {
  RasterDisplayService,
  RasterDisplayStats,
  RasterOpenOptions,
} from '../../domain/raster/view';
export type {
  RasterReadRequest,
  RasterReadResult,
  RasterWindow,
  RasterMetadata,
  RasterSource,
  RasterStyle,
} from '../../domain/raster/types';
export type { DatasetResolver, ReplacementRequest } from '../../domain/data/replacements';
import type {
  FeatureService,
  TopologyService,
  QueryService,
  IndexService,
} from '../../domain/data/queries';
export type {
  FeatureService,
  QueryService,
  FeatureQuery,
  IndexService,
  IndexOptions,
  IndexStats,
  TopologyService,
  FeatureObservation,
  FeatureBounds,
  FeatureLayerInfo,
  FeatureReadOptions,
  FeaturePageOptions,
  FeaturePage,
  VertexInspection,
} from '../../domain/data/queries';
import type { AttributeOperations } from '../../domain/operations/attributes';
export type {
  AttributeOperations,
  RowScalar,
  RowExpression,
  CalculateInput,
  RowFilter,
  FieldFilter,
  ClassificationMethod,
  ClassificationInput,
  Classification,
  JoinReduction,
  JoinInput,
  JoinReport,
  FillInput,
  FieldInput,
  SplitResult,
} from '../../domain/operations/attributes';
import type { AnalysisOperations } from '../../domain/operations/analysis';
export type {
  AnalysisOperations,
  BufferSummaryInput,
  GeometryCall,
  GeometryInput,
  MaskOptions,
  MergeInput,
  ProjectionInput,
  PublishedLayer,
  RangeInput,
  RegroupInput,
  SimplifyOptions,
} from '../../domain/operations/analysis';
import type { SourceService } from '../../domain/source/config';
import type { MapSnapshotService } from '../../domain/snapshots/map';
import type { WorkspaceSnapshotService } from '../../domain/snapshots/workspace';
import type { CommitResult, HistoryService, MutationService } from '../../domain/edit/changes';
import type { CRS, CRSService } from '../../domain/geo/crs/crs';
import type { ConnectionService } from '../../domain/connections/connection';
import type { OperationService } from '../../domain/operations/contract';
import type {
  InteractionService,
  RenderingService,
  SelectionService,
  HighlightService,
  MeasureService,
  ViewChange,
  StyleChange,
} from '../../domain/style/view';
import type { FeatureRef } from '../../domain/data/references';
import type { ValidationService } from '../../domain/validators/validation';
export type {
  CheckGeometryOptions,
  GeometryCheckReport,
  ValidationBatch,
  ValidationCheck,
  ValidationIssue,
  ValidationLayer,
  ValidationReport,
  ValidationService,
} from '../../domain/validators/validation';
import type { PersistenceService } from '../../domain/connections/persistence';
import type { CollaborationService } from '../../domain/collaboration/protocol';
import type { AttributeService } from '../../domain/edit/changes';
import type { EditingService } from '../../domain/edit/session';
export type {
  EditableVertex,
  EditingService,
  SnapOptions,
  SnapResult,
} from '../../domain/edit/session';
export type { AttributeService } from '../../domain/edit/changes';
export type {
  DeliveryResult,
  CollaborationService,
  CollaborationEnvelope,
  CollaborationTransport,
  CollaborationOptions,
  ReplicaClock,
} from '../../domain/collaboration/protocol';
export type { AdvancedEdit, SplitCutter } from '../../domain/edit/advanced';
export type {
  PreparedWrite,
  PersistenceStatus,
  PersistenceService,
  SaveTarget,
  SaveReceipt,
  WriteBundle,
  SaveOptions,
  Origin,
  Lineage,
} from '../../domain/connections/persistence';
export type {
  GeometryStats,
  Extent,
  Renderer,
  ViewChange,
  StyleChange,
  ToolEvent,
  Tool,
  InteractionService,
  SelectionService,
  HighlightService,
  HighlightStyle,
  RenderingService,
  RenderStats,
  Measurement,
  MeasureService,
} from '../../domain/style/view';
export type {
  Execution,
  OperationInputRef,
  OutputPolicy,
  OperationRequest,
  OperationDescriptor,
  OperationResources,
  OperationPlan,
  OperationDefinition,
  TaskState,
  OperationTask,
  OperationCheck,
  RunOptions,
  OperationService,
} from '../../domain/operations/contract';

export type {
  Change,
  ChangeImpact,
  ChangeKind,
  ChangeSet,
  CommitOutcome,
  CommitResult,
  DatasetImpact,
  FeatureChangeLease,
  HistorySummary,
  HistoryService,
  MutationService,
  SpatialExtent,
  Transaction,
  TransactionResult,
} from '../../domain/edit/changes';
export type { BasemapVisibility } from '../../domain/style/basemap';
export type { PointMarkerShape, LineDashStyle } from '../../shared/types/mapshaper-types';
export type {
  CirclePaint,
  FillLayerPaint,
  LinePaint,
  SymbolIconSettings,
  SymbolImage,
  SymbolLabeling,
  LayerSpecification,
  LayerType,
  RasterPaint,
  VectorLayerSpecification,
  StyleExpression,
  LabelOptions,
  IconOptions,
  SymbolStyle,
  SymbolLayout,
  SymbolPaint,
  LayerPaint,
  LayerLayout,
  CircleLayerSpecification,
  FillLayerSpecification,
  LineLayerSpecification,
  RasterLayerSpecification,
} from '../../domain/style/specification';

export type {
  Connection,
  ConnectionConfig,
  ConnectionStatus,
  ResourceInfo,
  ConnectionService,
  ConnectionSession,
} from '../../domain/connections/connection';
export type { CameraState, MapSnapshot, MapSnapshotService } from '../../domain/snapshots/map';
export type {
  CameraTransition,
  ScaleCalculationMethod,
  ScaleMetrics,
  ScaleOptions,
} from '../../domain/style/camera';
export type {
  AssetRef,
  ConnectionSnapshot,
  DataLayerSnapshot,
  DatasetSnapshot,
  JsonData,
  NoDataSnapshot,
  RasterDatasetSnapshot,
  RasterSnapshotMetadata,
  SerializableSourceConfig,
  SourceSnapshot,
  VectorDatasetSnapshot,
  WorkspaceSnapshot,
  WorkspaceSnapshotService,
} from '../../domain/snapshots/workspace';

export type { AccessAction, AccessRequest, Authorize } from '../../domain/source/access';
export type {
  TileOptions,
  AccessType,
  BinaryFile,
  ReadySourceLoadPlan,
  RemovePlan,
  ResourceLocator,
  Source,
  SourceAddOptions,
  SourceCapabilities,
  SourceConfig,
  SourceEntry,
  SourceInput,
  SourceInputSpec,
  SourceLayerSummary,
  SourceLoadItem,
  SourceLoadRequest,
  SourceOptions,
  SourcePreflightResult,
  SourceService,
  SourceStatus,
  SourceTarget,
  SourceType,
  SourceVersion,
} from '../../domain/source/config';
export type {
  ArcCollection,
  CoordinateLayout,
  DataLayer,
  DataLayerBase,
  DataTable,
  Dataset,
  DatasetInfo,
  RasterBandInfo,
  RasterDataset,
  FeatureId,
  FeatureIdVector,
  FieldSchema,
  FieldType,
  GeometryType,
  PathShapes,
  PointShapes,
  SignedArcId,
  VectorDataset,
  XY,
} from '../../domain/data/dataset';
export type {
  ArcRef,
  Cancellation,
  DataLayerRef,
  DataRevision,
  DatasetRef,
  FeatureRef,
  LayerRevision,
  Lease,
  MapLayerRef,
  NodeRef,
  PickResult,
  PointVertexRef,
  ReadOptions,
  SnapshotRef,
  SourceLayerRef,
  SourceRef,
  TopologyRef,
  VertexRef,
} from '../../domain/data/references';
export type { CRS, CRSService, CRSType } from '../../domain/geo/crs/crs';
export type { CancellationSignal } from '../../shared/cancellation-signal';
export type { EmapError, ErrorCode, ErrorReport } from '../../shared/emap-error';

/** Public keys installed on a runtime. Plugins augment the table at this entry point. */
export interface RuntimeServices {}

/** Optional projection backend for workspace data operations. */
export interface ProjectionService {
  createXYTransform(
    from: CRS,
    to: CRS,
  ): (xx: Float64Array, yy: Float64Array, signal?: CancellationSignal) => void;
}

/** Public workspace APIs, bound to the current caller. */
export interface WorkspaceServices {
  crsService: CRSService;
  projection: ProjectionService;
  sources: SourceService;
  features: FeatureService;
  validators: ValidationService;
  query: QueryService;
  indexes: IndexService;
  topology: TopologyService;
  rasters: RasterService;
  snapshot: WorkspaceSnapshotService;
  history: HistoryService;
  attributes: AttributeService;
  mutation: MutationService;
  connections: ConnectionService;
  operations: OperationCalls;
  persistence: PersistenceService;
  collaboration: CollaborationService;
}

/** Public APIs local to a single map. */
export interface EmapServices {
  basemap: import('../../domain/style/basemap').BasemapVisibility;
  raster: RasterDisplayService;
  snapshot: MapSnapshotService;
  interactions: InteractionService;
  rendering: RenderingService;
  selection: SelectionService;
  highlight: HighlightService;
  editing: EditingService;
  measure: MeasureService;
}

/** Event names and payloads emitted within a runtime. */
export interface RuntimeEvents {}

/** Event names and payloads emitted within a workspace. */
export interface WorkspaceEvents {
  commit: CommitResult;
  'access-changed': undefined;
  error: { readonly error: unknown };
}

/** Authority-bound map view of a shared workspace. */
export interface WorkspaceView {
  readonly id: string;
  readonly crs?: CRS;
  readonly services: Services<WorkspaceServices>;
  readonly sources: SourceService;
}

/** Minimal, caller-bound access to a map without its host or plugin lifecycle. */
export interface MapAccess {
  readonly workspace: WorkspaceView;
  readonly readOnly: boolean;
  can(action: AccessAction, target?: { readonly source: string }): Promise<boolean>;
  canUndo(): boolean;
  canRedo(): boolean;
  undoAsync(): Promise<boolean>;
  redoAsync(): Promise<boolean>;
}

/** Event names and payloads emitted within a map. */
export interface EmapEvents {
  /** Recheck the accessible workspace history, independent of displayed layers. */
  'history-changed': undefined;
  rastererror: { readonly layerId: string; readonly error: Error };
  dispose: undefined;
  sources: undefined;
  interactionstart: undefined;
  interactionend: undefined;
  move: ViewChange;
  crs: ViewChange;
  resize: { readonly width: number; readonly height: number };
  style: StyleChange;
  selection: readonly FeatureRef[];
  highlight: readonly FeatureRef[];
  render: { readonly frame: number };
  tool: { readonly active?: string };
  commit: CommitResult;
  'access-changed': undefined;
  error: { readonly error: unknown };
}

/** Operation IDs and their input and output contracts. */
export interface OperationMap extends AnalysisOperations, AttributeOperations {}

/** Read-only discovery of currently available local services. */
export interface Services<S> {
  has<K extends keyof S & string>(key: K): boolean;
  get<K extends keyof S & string>(key: K): S[K] | undefined;
  require<K extends keyof S & string>(key: K): S[K];
  list(): readonly (keyof S & string)[];
}

/** Typed dispatch and the separate runtime-validated path for dynamic IDs. */
export interface OperationCalls extends OperationService {
  run<K extends keyof OperationMap & string>(
    id: K,
    input: OperationMap[K] extends { input: infer I } ? I : never,
    options?: { readonly signal?: CancellationSignal },
  ): Promise<OperationMap[K] extends { output: infer O } ? O : never>;
  runDynamic(
    id: string,
    input: unknown,
    options?: { readonly signal?: CancellationSignal },
  ): Promise<unknown>;
}
