export type RenderAction = 'redraw' | 'nav';

export interface AffineDelta {
  tx: number;
  ty: number;
  sx: number;
  sy: number;
}

export interface RenderRequest {
  action?: RenderAction;
  navDelta?: AffineDelta;
}

export type { ExpressionEvaluationPolicy, MapOptions } from './map-options';
export type {
  QueryFeaturesOptions,
  QueriedFeature,
  FeatureRef,
  HighlightStyle,
} from './query-types';
export type {
  SplitCutter,
  SplitFeatureOptions,
  DragSessionOptions,
  FeatureTranslateSession,
  FeatureAffineSession,
  SplitSelectedOptions,
  SplitSelectedResult,
  ReshapeSelectedOptions,
  AddRingOptions,
  DeleteRingOptions,
  FillRingOptions,
  AddPartOptions,
  DeletePartOptions,
  ReshapeSelectedResult,
  AutoCompletePolygonOptions,
  AutoCompletePolygonResult,
  MergeSelectedOptions,
  EditVertexShapePart,
  EditVertexShape,
  EditVertexArcs,
  EditVertexState,
} from './edit-types';
export type {
  ClipEraseOptions,
  BufferOptions,
  ExplodeOptions,
  InnerlinesOptions,
  FilterIslandsOptions,
  FilterSliversOptions,
  FilterGeomOptions,
  AffineLayerOptions,
  IntersectionPointsLayerOptions,
  ProjectLayerOutputOptions,
  ProjectLayerExport,
  ProjectOptions,
  PointsMode,
  LinesOptions,
  PolygonsOptions,
  PointsOptions,
} from './ops/geometry-options';
export type {
  DissolveOptions,
  SnapOptions,
  RebuildTopologyOptions,
  CheckGeometryOptions,
  GeometryCheckReport,
  SimplifyMethod,
  SimplifyOptions,
  CleanOptions,
  MosaicOptions,
  UnionOptions,
  DivideOptions,
} from './ops/topology-options';
export type {
  ApplyExpressionOptions,
  FilterOptions,
  SortFeaturesOptions,
  UniqueFeaturesOptions,
  FilterFieldsOptions,
  DataFillOptions,
  JoinTableData,
  JoinTableOptions,
  RenameFieldsOptions,
  ClassifyFeaturesOptions,
  ClassificationResult,
} from './ops/attribute-options';
export type {
  RenameLayerOptions,
  SplitLayerOptions,
  DropLayerOptions,
  MergeLayersOptions,
} from './ops/layer-options';
export type { ExportSnapshotOptions, LoadSnapshotOptions } from './snapshot';
export { DEFAULT_WORKER_THRESHOLD } from './worker-routing';
