import type {
  AdvancedEdit,
  Change,
  MapInstance,
  OperationMap,
  OperationTask,
  Workspace,
} from '../../../src';
import type * as data from '../../../src/runtime/plugins/data/io';
import type * as maplibre from '../../../src/runtime/plugins/basemap/plugin';
import type * as runtime from '../../../src/runtime/sdk/runtime';
import type * as editor from '../../../src/runtime/presets/editor';

type Inventory = typeof import('../../fixtures/migration/v0.18.json');
type Keys<T> = keyof T & string;
type Member<T> =
  | Keys<T>
  | {
      [K in Keys<T>]: T[K] extends object ? `${K}.${Keys<T[K]>}` : never;
    }[Keys<T>];

type Destination =
  | `map.${Member<MapInstance>}`
  | `workspace.${Member<Workspace>}`
  | `change:${Change['type']}`
  | `advanced:${AdvancedEdit['type']}`
  | `operation:${Keys<OperationMap>}`
  | `OperationTask.${Keys<OperationTask>}`
  | `/data ${Keys<typeof data>}`
  | `/maplibre ${Keys<typeof maplibre>}`
  | `/runtime ${Keys<typeof runtime>}`
  | Keys<typeof editor>
  | 'host';
type Migration = readonly [destination: Destination, guidance?: string];

export const capabilityRoutes = {
  'mapshaper.clipLayer': ['operation:geometry.clip'],
  'mapshaper.eraseLayer': ['operation:geometry.erase'],
  'mapshaper.dissolveLayer': ['operation:geometry.dissolve'],
  'mapshaper.bufferLayer': [
    'operation:geometry.buffer',
    'For meters supply a projected metric layer. Select units explicitly.',
  ],
  'mapshaper.applyExpression': [
    'operation:fields.calculate',
    'Use a typed expression tree. Arbitrary JavaScript is unsupported.',
  ],
  'mapshaper.filterFeatures': [
    'operation:features.filter',
    'Use a RowFilter. No executable strings.',
  ],
  'mapshaper.filterIslands': ['operation:geometry.filter-islands'],
  'mapshaper.filterSlivers': ['operation:geometry.filter-slivers'],
  'mapshaper.filterGeom': [
    'operation:geometry.filter-bounds',
    'Select with an explicit bounding box.',
  ],
  'mapshaper.explodeLayer': ['operation:geometry.explode'],
  'mapshaper.innerlinesLayer': ['operation:geometry.innerlines'],
  'mapshaper.snapLayer': ['operation:geometry.snap'],
  'mapshaper.cleanLayer': ['operation:geometry.clean'],
  'mapshaper.mosaicLayer': ['operation:geometry.mosaic'],
  'mapshaper.unionLayers': ['operation:geometry.union'],
  'mapshaper.divideLayer': ['operation:geometry.divide'],
  'mapshaper.pointsLayer': ['operation:geometry.points'],
  'mapshaper.linesLayer': ['operation:geometry.lines'],
  'mapshaper.polygonsLayer': ['operation:geometry.polygons'],
  'mapshaper.simplifyLayer': ['operation:geometry.simplify'],
  'mapshaper.projectLayer': [
    'operation:geometry.reproject',
    'Choose an output policy explicitly for a temporary projection.',
  ],
  'mapshaper.affineLayer': [
    'operation:geometry.affine',
    'Whole input by default. For an in-place selection use advanced editing.',
  ],
  'mapshaper.renameLayer': ['operation:layers.rename'],
  'mapshaper.mergeLayers': ['operation:layers.merge'],
  'mapshaper.splitLayer': ['operation:layers.split'],
  'mapshaper.dropLayer': [
    'change:layer.delete',
    'Deleting the final native layer may require removing the source.',
  ],
  'mapshaper.sortFeatures': [
    'operation:features.sort',
    'Choose field keys and ordering instead of JavaScript.',
  ],
  'mapshaper.uniqueFeatures': ['operation:features.unique'],
  'mapshaper.filterFields': ['operation:fields.keep'],
  'mapshaper.renameFields': ['operation:fields.rename', 'Provide a validated field mapping.'],
  'mapshaper.classifyFeatures': [
    'operation:features.classify',
    'Supply explicit classes, limits or categories.',
  ],
  'mapshaper.joinTable': [
    'operation:fields.join',
    'Use a source layer reference with explicit join keys and reductions.',
  ],
  'mapshaper.dataFill': ['operation:fields.fill', 'Use adjacency on a polygon layer.'],
  'mapshaper.rebuildTopology': [
    'operation:sources.regroup',
    'Target the same source to rebuild all owners. A new target separates full sources.',
  ],
  'mapshaper.checkGeometry': [
    'workspace.validators.checkGeometry',
    'Supply a native layer and optional snapshot.',
  ],
  'mapshaper.intersectionPointsLayer': ['operation:geometry.intersections'],
  'mapshaper.mergeSelected': ['advanced:mergeSelected'],
  'mapshaper.splitSelected': ['advanced:splitSelected'],
  'mapshaper.reshapeSelected': ['advanced:reshapeSelected'],
  'mapshaper.autoCompletePolygon': ['advanced:autoCompletePolygon'],
  'mapshaper.addRing': ['advanced:addRing'],
  'mapshaper.deleteRing': ['advanced:deleteRing'],
  'mapshaper.fillRing': ['advanced:fillRing'],
  'mapshaper.addPart': ['advanced:addPart'],
  'mapshaper.deletePart': ['advanced:deletePart'],
  'attributes.setFeatureProperty': ['map.attributes.update', 'Use a one-field patch.'],
  'attributes.setFeatureProperties': [
    'map.attributes.update',
    'Supply a patch keyed by field name.',
  ],
  'attributes.addField': ['change:field.add'],
  'attributes.removeField': ['change:field.remove'],
  'attributes.renameField': ['change:field.rename'],
  'edit.splitSharedNode': [
    'map.editing.beginVertex',
    'Request detach and move the vertex. Coincident splits alone are a no-op.',
  ],
  'edit.translateSelected': ['advanced:moveSelected', 'Use native dataset coordinates.'],
  'edit.rotateSelected': [
    'advanced:rotateSelected',
    'Specify the anchor and clockwise angle in degrees.',
  ],
  'edit.scaleSelected': ['advanced:scaleSelected', 'Specify the anchor and positive scale factor.'],
  'layers.addLayer': ['map.addLayer'],
  'layers.removeLayer': ['map.removeLayer'],
  'layers.getLayer': ['map.getLayer'],
  'layers.getLayers': ['map.getLayers'],
  'layers.getRenderedLayers': [
    'map.getLayers',
    'Filter map layer specifications for your UI. Use queryRenderedFeatures for actual hits.',
  ],
  'layers.setLayerVisibility': ['map.setLayerVisibility'],
  'layers.setPaintProperty': ['map.setPaintProperty'],
  'layers.setLayerSymbol': ['map.setSymbol'],
  'layers.removeLayerSymbol': ['map.setSymbol', 'Omit the symbol argument.'],
  'layers.setSymbolLayoutProperty': [
    'map.setSymbol',
    'Update the symbol specification and pass the complete value.',
  ],
  'layers.setSymbolPaintProperty': [
    'map.setSymbol',
    'Update the symbol specification and pass the complete value.',
  ],
  'layers.setLayerIcon': ['map.applyStyle', 'Supply a complete layer style with an icon.'],
  'layers.setLayerLabel': ['map.setLabel'],
  'layers.setFilter': ['map.setFilter'],
  'layers.getFilter': ['map.getFilter'],
  'layers.moveLayer': ['map.moveLayer'],
  'source.createLayer': [
    'map.addSource',
    'Import features into a new vector source and add a map layer referencing its native layer.',
  ],
  'source.removeSource': ['map.removeSource'],
  'source.getSource': ['map.getSource'],
  'projection.setCRS': [
    'map.setDisplayCRS',
    'Changes the view. Use sources.declareCRS for storage metadata and geometry.reproject for coordinate conversion.',
  ],
  'projection.reproject': [
    'operation:geometry.reproject',
    'Select a layer and a supported CRS. Default publication creates a new source.',
  ],
  'view.getCRS': ['map.getDisplayCRS', 'Read the source descriptor for its storage CRS.'],
  'view.setGeometryLod': ['map.setGeometryLod'],
  'view.setScreenPathFiltering': ['map.setScreenPathFiltering'],
  'view.getCenter': ['map.getCenter'],
  'view.getZoom': ['map.getZoom'],
  'view.getTransform': ['map.getCamera', 'Use project and unproject for coordinate conversion.'],
  'view.getExtent': ['map.getExtent'],
  'view.reset': ['map.resetView'],
  'view.zoomIn': [
    'map.jumpTo',
    'Derive a complete camera from getCamera. Scale is a multiplier, not a tile level.',
  ],
  'view.zoomOut': [
    'map.jumpTo',
    'Derive a complete camera from getCamera. Scale is a multiplier, not a tile level.',
  ],
  'view.jumpTo': ['map.jumpTo', 'Supply a complete camera with center and scale.'],
  'view.setCenter': [
    'map.jumpTo',
    'Derive a complete camera from getCamera. Scale is a multiplier, not a tile level.',
  ],
  'view.setZoom': [
    'map.jumpTo',
    'Derive a complete camera from getCamera. Scale is a multiplier, not a tile level.',
  ],
  'view.easeTo': ['map.easeTo'],
  'view.panTo': ['map.easeTo', 'Resolve the target camera in the view CRS.'],
  'view.panBy': ['map.easeTo', 'Resolve the target camera in the view CRS.'],
  'view.zoomTo': ['map.easeTo', 'Resolve the target camera in the view CRS.'],
  'view.flyTo': ['map.flyTo'],
  'view.stop': ['map.stop'],
  'view.project': ['map.project'],
  'view.unproject': ['map.unproject'],
  'selection.setHighlightedFeatures': ['map.highlight.set'],
  'selection.clearHighlightedFeatures': ['map.highlight.clear'],
  'selection.setHighlightStyle': ['map.highlight.setStyle'],
  'selection.select': ['map.selection.set', 'Pass stable feature references.'],
  'selection.deselect': [
    'map.selection.set',
    'Remove the chosen references from getAll and replace the set.',
  ],
  'selection.clearSelection': ['map.selection.clear'],
  'selection.getSelection': ['map.selection.getAll'],
  'selection.isSelected': ['map.selection.has'],
  'history.undo': ['map.undoAsync'],
  'history.redo': ['map.redoAsync'],
  'history.canUndo': ['map.canUndo'],
  'history.canRedo': ['map.canRedo'],
  'history.clearHistory': ['map.history.clear'],
  'query.queryFeatures': [
    'map.queryRenderedFeatures',
    'Screen positions use CSS pixels. Use workspace.query.features for a data-space region.',
  ],
} as const satisfies Record<keyof Inventory['methods'], Migration>;

export const memberRoutes = {
  ctx: ['map.ctx', 'Use only in a trusted host. UI code should receive bound services.'],
  ready: ['map.ready', 'Resolves when the local plugin set is ready.'],
  create: ['createEditor', 'Await factory readiness. Pass the container explicitly.'],
  getRenderer: ['map.getRenderer'],
  controls: ['map.addControl', 'Own controls by instance and release them with removeControl.'],
  capabilities: [
    'map.operations',
    'Discover the installed workspace operations. Use the /ai entry to project a host-controlled tool list.',
  ],
  formats: [
    '/data vectorFormatPlugin',
    'Install a codec with the data preset, before loading its inputs.',
  ],
  fire: [
    '/runtime emitLocal',
    'Plugin events only. The catalog publishes its own commit receipts.',
  ],
  remove: ['map.dispose', 'Await owned resources. Dispose a borrowed workspace separately.'],
  dispose: ['map.dispose'],
  layers: [
    'map.sources.getSource',
    'Call getLayers on the source for native layers. Map layers are separate.',
  ],
  features: ['map.features'],
  cancelWorkerJobs: [
    'OperationTask.cancel',
    'Only cancel jobs your host submitted. Pass AbortSignal to individual reads.',
  ],
  setExpressionPolicy: [
    'host',
    'Free-form JavaScript expressions are retired. Use RowExpression and a trusted host policy.',
  ],
  getExpressionPolicy: [
    'host',
    'Free-form JavaScript expressions are retired. Use RowExpression and a trusted host policy.',
  ],
  on: [
    'map.on',
    'Use the returned unsubscribe function and filter feature references in the handler.',
  ],
  off: ['map.off'],
  once: ['map.once', 'The returned unsubscribe function cancels a pending listener.'],
  getCanvasContainer: [
    'map.getContainer',
    'The host owns this element. Renderer surfaces are private.',
  ],
  getEditMode: ['map.interactions.active'],
  setEditMode: [
    'map.interactions.activate',
    'Use acquire for a temporary tool and release its handle.',
  ],
  setEditVertexState: [
    'map.editing.preview',
    'Begin a vertex session first. The coordinate stays private to the map until finish.',
  ],
  clearEditVertexState: ['map.editing.cancel'],
  setEditDrawState: [
    'map.editing.setTarget',
    'Choose a native layer and acquire draw. Keep custom sketch presentation in the host.',
  ],
  clearEditDrawState: ['map.editing.cancel'],
  setEditMeasurementState: ['map.measure.add', 'Install the measurement plugin on this map.'],
  clearEditMeasurementState: ['map.measure.clear'],
  preflightSource: ['map.sources.preflightSource'],
  addSource: ['map.addSource'],
  createLayer: [
    'map.addSource',
    'Import features into a new vector source and add a map layer referencing its native layer.',
  ],
  confirmSource: [
    'map.sources.confirmSource',
    'Use the short-lived plan from preflightSource or resumeSource.',
  ],
  removeSource: ['map.removeSource'],
  getSource: ['map.getSource'],
  exportSnapshot: [
    'workspace.snapshot.capture',
    'Capture the data once and call map.snapshot.capture per window. These are separate versioned records.',
  ],
  loadSnapshot: [
    'workspace.snapshot.restore',
    'Restore data first and map.snapshot.restore second. Convert old projects outside this SDK.',
  ],
  addLayer: ['map.addLayer'],
  removeLayer: ['map.removeLayer'],
  getLayer: ['map.getLayer'],
  getLayers: ['map.getLayers'],
  getRenderedLayers: [
    'map.getLayers',
    'Filter map layer specifications for your UI. Use queryRenderedFeatures for actual hits.',
  ],
  setLayerVisibility: ['map.setLayerVisibility'],
  setPaintProperty: ['map.setPaintProperty'],
  setLayerIcon: ['map.applyStyle', 'Supply a complete layer style with an icon.'],
  setLayerSymbol: ['map.setSymbol'],
  removeLayerSymbol: ['map.setSymbol', 'Omit the symbol argument.'],
  setSymbolLayoutProperty: [
    'map.setSymbol',
    'Update the symbol specification and pass the complete value.',
  ],
  setSymbolPaintProperty: [
    'map.setSymbol',
    'Update the symbol specification and pass the complete value.',
  ],
  setLayerLabel: ['map.setLabel'],
  setFilter: ['map.setFilter'],
  getFilter: ['map.getFilter'],
  moveLayer: ['map.moveLayer'],
  getCRS: ['map.getDisplayCRS', 'Read the source descriptor for its storage CRS.'],
  setGeometryLod: ['map.setGeometryLod'],
  setScreenPathFiltering: ['map.setScreenPathFiltering'],
  setCRS: [
    'map.setDisplayCRS',
    'Changes the view. Use sources.declareCRS for storage metadata and geometry.reproject for coordinate conversion.',
  ],
  reproject: [
    'operation:geometry.reproject',
    'Select a layer and a supported CRS. Default publication creates a new source.',
  ],
  getCenter: ['map.getCenter'],
  getZoom: ['map.getZoom'],
  getScaleMetrics: ['map.getScaleMetrics'],
  getTransform: ['map.getCamera', 'Use project and unproject for coordinate conversion.'],
  getExtent: ['map.getExtent'],
  setExtent: ['map.setExtent'],
  reset: ['map.resetView'],
  addControl: ['map.addControl'],
  removeControl: ['map.removeControl'],
  zoomIn: [
    'map.jumpTo',
    'Derive a complete camera from getCamera. Scale is a multiplier, not a tile level.',
  ],
  zoomOut: [
    'map.jumpTo',
    'Derive a complete camera from getCamera. Scale is a multiplier, not a tile level.',
  ],
  jumpTo: ['map.jumpTo', 'Supply a complete camera with center and scale.'],
  setCenter: [
    'map.jumpTo',
    'Derive a complete camera from getCamera. Scale is a multiplier, not a tile level.',
  ],
  setZoom: [
    'map.jumpTo',
    'Derive a complete camera from getCamera. Scale is a multiplier, not a tile level.',
  ],
  easeTo: ['map.easeTo'],
  panTo: ['map.easeTo', 'Resolve the target camera in the view CRS.'],
  panBy: ['map.easeTo', 'Resolve the target camera in the view CRS.'],
  zoomTo: ['map.easeTo', 'Resolve the target camera in the view CRS.'],
  flyTo: ['map.flyTo'],
  fitBounds: ['map.fitBounds'],
  stop: ['map.stop'],
  render: ['map.rendering.requestRender', 'Coalesces requests on a frame.'],
  project: ['map.project'],
  unproject: ['map.unproject'],
  resize: ['map.resize'],
  queryFeatures: [
    'map.queryRenderedFeatures',
    'Screen positions use CSS pixels. Use workspace.query.features for a data-space region.',
  ],
  prebuildSpatialIndex: ['workspace.indexes.prebuild'],
  clearSpatialIndex: ['workspace.indexes.clear', 'Requires manage permission on all owners.'],
  setHighlightedFeatures: ['map.highlight.set'],
  clearHighlightedFeatures: ['map.highlight.clear'],
  setHighlightStyle: ['map.highlight.setStyle'],
  select: ['map.selection.set', 'Pass stable feature references.'],
  deselect: ['map.selection.set', 'Remove the chosen references from getAll and replace the set.'],
  clearSelection: ['map.selection.clear'],
  getSelection: ['map.selection.getAll'],
  isSelected: ['map.selection.has'],
  deleteSelected: ['map.editing.deleteSelected'],
  pushCommand: [
    'map.mutation.apply',
    'Submit a validated ChangeSet. Hosts cannot push arbitrary history callbacks.',
  ],
  undo: ['map.undoAsync'],
  redo: ['map.redoAsync'],
  canUndo: ['map.canUndo'],
  canRedo: ['map.canRedo'],
  clearHistory: ['map.history.clear'],
  beginTransaction: ['map.mutation.begin', 'Stage typed changes. Commit once or roll back.'],
  bindHistoryShortcuts: [
    'host',
    'The focused editor already handles undo and redo. Avoid a second window listener.',
  ],
  ops: [
    'map.operations',
    'Install analysis and compute for analytical commands. Basic editing only requires mutation.',
  ],
  editSession: ['map.editing'],
  attributes: ['map.attributes'],
  validators: ['workspace.validators'],
  mapLibreServices: [
    '/maplibre createMapLibreServiceManager',
    'Install mapLibreBasemapPlugin for an attached basemap.',
  ],
  dragPan: ['map.interactions.enable', 'Navigation tool ID pan.'],
  scrollZoom: ['map.interactions.enable', 'Navigation tool ID wheel.'],
  clickSelect: [
    'map.interactions.acquire',
    'Acquire select and release the handle when the panel closes.',
  ],
  boxSelect: [
    'map.interactions.acquire',
    'Acquire box and release the handle when the panel closes.',
  ],
  lassoSelect: [
    'map.interactions.acquire',
    'Acquire lasso and release the handle when the panel closes.',
  ],
  vertexEdit: [
    'map.interactions.acquire',
    'Acquire vertex and release the handle when the panel closes.',
  ],
  drawFeature: [
    'map.interactions.acquire',
    'Acquire draw and release the handle when the panel closes.',
  ],
  splitFeature: ['advanced:splitSelected'],
  reshapeFeature: ['advanced:reshapeSelected'],
  autoCompletePolygon: ['advanced:autoCompletePolygon'],
  ringEdit: ['map.editing.advanced', 'Select addRing, deleteRing or fillRing.'],
  partEdit: ['map.editing.advanced', 'Select addPart or deletePart.'],
  measure: ['map.measure'],
  transformFeature: [
    'map.editing.advanced',
    'Move, rotate or scale explicit feature IDs in a native layer.',
  ],
} as const satisfies Record<keyof Inventory['sdk'], Migration>;
