# Migrate an eMAP 0.18 integration

Start a new host with the [integration guide](integration.md). Pick the headless, viewer or editor preset, register optional plugins, then port each workflow below. This is a breaking API change. The old names in this inventory are references for readers and are never installed as command aliases.

For a gradual rollout, keep the last working application bundle and its original files together. Import a copy of the source data into a separate workspace, compare feature IDs, geometry, fields and CRS, then save new workspace and per-map snapshots separately. The archive plugin accepts MSX vector exchange data via `addSource` with `type: 'vector'` and `format: 'msx'`. Recreate the application layout, map styles and authorization in the new host. Historical project files and command logs still need their original reader. To roll back, reopen the saved files with the previous bundle. Never overwrite the only copy during migration.

## Upgrade optional adapters

For a MapLibre basemap, use `maplibre-gl@^6.23.1` and copy the standalone
`maplibre-gl-worker.mjs` from the new distribution. Remove the previous
shared module from your deployment manifest. For Parquet, install
`parquet-wasm@^0.9.0` and serve the matching WASM binary. Keep
`apache-arrow@^17.0.0` paired with `@duckdb/duckdb-wasm@1.33.1-dev64.0`
when using the DuckDB adapter. Replace cached assets together when switching
versions or rolling back. See the [integration guide](integration.md).

## Architecture decision record

**Decision.** A workspace owns the committed data for every map that opens it. The host can combine an editor, a read-only map and a headless consumer without copying the project for each window. Each map owns its display layers, camera, renderer and active tools. The parent runtime hosts Cordis plugins. The three scopes have separate readiness and disposal. This is a breaking change to plugin installation, data access and saved projects.

**Why.** A shared boundary can belong to several sources, including one the active map does not display. A map-local edit can miss those owners. Giving each map its own editable geometry also makes undo and writeback ambiguous. The workspace can resolve every owner before publication, check the caller’s access and reject the whole change on a conflict. Map clients receive a restricted view. Only the trusted host keeps the full workspace.

**Consequences for integrators.**

- Store a stable feature reference and check its revision after asynchronous work. A source can be replaced under the same ID. Array positions, arc addresses and display layer names cannot identify a record across rebuilds.
- Submit changes through the mutation service. A drag keeps a private preview and publishes once on release. A first edit can build a reverse index and copy coordinate columns. Budget for the old and new data to coexist during the commit and for snapshots held by history.
- Use `limits.maxMemoryBytes` on the workspace to bound tracked allocations. The default is 512 MiB. This covers retained columns, index generations, internal copies and tracked device allocations. Attribute bytes are estimates. Measure the browser heap, external runtimes and driver memory separately when sizing a production host.
- When the vertex tool is active, an idle browser can prepare one disposable set of coordinate and bounding-box columns for the workspace. It uses at most 32 MiB and one eighth of the remaining budget. Preparing it consumes CPU even if the next drag is cancelled. Preparation is disabled during vertex previews. A write consumes the copy only if the input columns still match. Memory pressure evicts it first. Without an idle copy, release allocates private columns before writing.
- Subscribe to `commit` on the workspace for all authorized changes. A map receives commits affecting its display or originating from that instance. Listen to `sources` for directory updates and `history-changed` for changes in undo or redo availability. Use `history.peek('undo')` for an authorized summary. To inspect a specific changed feature, call `sources.leaseChange(event.commitId, ref)` inside the commit listener and release the lease in a `finally` block.
- The native DataTable provider loads Mapshaper on the first import with attributes. Importing points or tables alone does not construct arcs. Loading an empty viewer, a tile layer or a raster does not require this provider.
- Choose a preset and declare optional services. Basic queries and display do not require an operation registry. A first topology build or analysis can load another module. Ship the workers and vendor files with their corresponding entry points.
- Persist shared data and each view independently. Keep credentials and window layout in the host. Detach borrowed maps before disposing their workspace. Device buffers and worker handles are rebuilt when needed.

## Service methods

This inventory uses the 110 generated capabilities at f47372d. Signatures describe the original service, including its return type. The old dispatcher unwrapped successful OpResult values and rejected failures. The effects and undo flags are those of the old descriptors. By default the former agent entry permitted only read effects. A host-supplied authorizer could replace that rule.

In the new API, operations.run takes a string ID and one typed input object. For another output mode use check, plan and execute on the caller-bound service. Inspect the live plan for effects, source owners and target resources. The [operation guide](operation-tools.md) covers read access and write approval. Operations returning a published layer expose a reference and a commit receipt. Direct edits use stable source, layer and feature references, and return a commit outcome. Await transactions and undo.

- Geometry operations, layers.merge and layers.split default to a new output with read and manage checks. Replacement and appending require edit access to the resolved owners. A preview does not grant authority to publish.
- Column edits, layer renaming and feature filtering require read and edit access. Regrouping checks read, manage and edit for all affected owners. Export and writeback are separate actions.
- Direct services enforce the caller binding. The host controls the available sources, permissions and plugins. Camera, highlighting and selection state are local to one map.

| Former ID | Former service signature | Effects | Undo | New entry and differences |
| --- | --- | --- | --- | --- |
| `mapshaper.clipLayer` | `clipLayer(opts: ClipEraseOptions): Promise<OpResult>` | document+selection | yes | `operations.run(geometry.clip)` |
| `mapshaper.eraseLayer` | `eraseLayer(opts: ClipEraseOptions): Promise<OpResult>` | document+selection | yes | `operations.run(geometry.erase)` |
| `mapshaper.dissolveLayer` | `dissolveLayer(opts: DissolveOptions): Promise<OpResult>` | document+selection | yes | `operations.run(geometry.dissolve)` |
| `mapshaper.bufferLayer` | `bufferLayer(opts: BufferOptions): Promise<OpResult>` | document+selection | yes | `operations.run(geometry.buffer)` For meters supply a projected metric layer. Select units explicitly. |
| `mapshaper.applyExpression` | `applyExpression(opts: ApplyExpressionOptions): Promise<OpResult>` | document | yes | `operations.run(fields.calculate)` Use a typed expression tree. Arbitrary JavaScript is unsupported. |
| `mapshaper.filterFeatures` | `filterFeatures(opts: FilterOptions): Promise<OpResult>` | document+selection | yes | `operations.run(features.filter)` Use a RowFilter. No executable strings. |
| `mapshaper.filterIslands` | `filterIslands(opts: FilterIslandsOptions): Promise<OpResult>` | document+selection | yes | `operations.run(geometry.filter-islands)` |
| `mapshaper.filterSlivers` | `filterSlivers(opts: FilterSliversOptions): Promise<OpResult>` | document+selection | yes | `operations.run(geometry.filter-slivers)` |
| `mapshaper.filterGeom` | `filterGeom(opts: FilterGeomOptions): Promise<OpResult>` | document+selection | yes | `operations.run(geometry.filter-bounds)` Select with an explicit bounding box. |
| `mapshaper.explodeLayer` | `explodeLayer(opts: ExplodeOptions): Promise<OpResult>` | document+selection | yes | `operations.run(geometry.explode)` |
| `mapshaper.innerlinesLayer` | `innerlinesLayer(opts: InnerlinesOptions): Promise<OpResult>` | document+selection | yes | `operations.run(geometry.innerlines)` |
| `mapshaper.snapLayer` | `snapLayer(opts: SnapOptions): Promise<OpResult>` | document+selection | yes | `operations.run(geometry.snap)` |
| `mapshaper.cleanLayer` | `cleanLayer(opts: CleanOptions): Promise<OpResult>` | document+selection | yes | `operations.run(geometry.clean)` |
| `mapshaper.mosaicLayer` | `mosaicLayer(opts: MosaicOptions): Promise<OpResult>` | document+selection | yes | `operations.run(geometry.mosaic)` |
| `mapshaper.unionLayers` | `unionLayers(opts: UnionOptions): Promise<OpResult>` | document+selection | yes | `operations.run(geometry.union)` |
| `mapshaper.divideLayer` | `divideLayer(opts: DivideOptions): Promise<OpResult>` | document+selection | yes | `operations.run(geometry.divide)` |
| `mapshaper.pointsLayer` | `pointsLayer(opts: PointsOptions): Promise<OpResult>` | document+selection | yes | `operations.run(geometry.points)` |
| `mapshaper.linesLayer` | `linesLayer(opts: LinesOptions): Promise<OpResult>` | document+selection | yes | `operations.run(geometry.lines)` |
| `mapshaper.polygonsLayer` | `polygonsLayer(opts: PolygonsOptions): Promise<OpResult>` | document+selection | yes | `operations.run(geometry.polygons)` |
| `mapshaper.simplifyLayer` | `simplifyLayer(opts: SimplifyOptions): Promise<OpResult>` | document+selection | yes | `operations.run(geometry.simplify)` |
| `mapshaper.projectLayer` | `projectLayer(opts: ProjectOptions): Promise<OpResult<ProjectLayerExport>>` | read | no | `operations.run(geometry.reproject)` Choose an output policy explicitly for a temporary projection. |
| `mapshaper.affineLayer` | `affineLayer(opts: AffineLayerOptions): Promise<OpResult>` | document | yes | `operations.run(geometry.affine)` Whole input by default. For an in-place selection use advanced editing. |
| `mapshaper.renameLayer` | `renameLayer(opts: RenameLayerOptions): Promise<OpResult>` | document | yes | `operations.run(layers.rename)` |
| `mapshaper.mergeLayers` | `mergeLayers(opts: MergeLayersOptions): Promise<OpResult>` | document+selection | yes | `operations.run(layers.merge)` |
| `mapshaper.splitLayer` | `splitLayer(opts: SplitLayerOptions): Promise<OpResult>` | document+selection | yes | `operations.run(layers.split)` |
| `mapshaper.dropLayer` | `dropLayer(opts: DropLayerOptions): Promise<OpResult>` | document+selection | yes | `mutation.apply → layer.delete` Deleting the final native layer may require removing the source. |
| `mapshaper.sortFeatures` | `sortFeatures(opts: SortFeaturesOptions): Promise<OpResult>` | document+selection | yes | `operations.run(features.sort)` Choose field keys and ordering instead of JavaScript. |
| `mapshaper.uniqueFeatures` | `uniqueFeatures(opts: UniqueFeaturesOptions): Promise<OpResult>` | document+selection | yes | `operations.run(features.unique)` |
| `mapshaper.filterFields` | `filterFields(opts: FilterFieldsOptions): Promise<OpResult>` | document | yes | `operations.run(fields.keep)` |
| `mapshaper.renameFields` | `renameFields(opts: RenameFieldsOptions): Promise<OpResult>` | document | yes | `operations.run(fields.rename)` Provide a validated field mapping. |
| `mapshaper.classifyFeatures` | `classifyFeatures(opts: ClassifyFeaturesOptions): Promise<OpResult<ClassificationResult>>` | document | yes | `operations.run(features.classify)` Supply explicit classes, limits or categories. |
| `mapshaper.joinTable` | `joinTable(opts: JoinTableOptions): Promise<OpResult>` | document | yes | `operations.run(fields.join)` Use a source layer reference with explicit join keys and reductions. |
| `mapshaper.dataFill` | `dataFill(opts: DataFillOptions): Promise<OpResult>` | document | yes | `operations.run(fields.fill)` Use adjacency on a polygon layer. |
| `mapshaper.rebuildTopology` | `rebuildTopology(opts: RebuildTopologyOptions): Promise<OpResult>` | document+selection | yes | `operations.run(sources.regroup)` Target the same source to rebuild all owners. A new target separates full sources. |
| `mapshaper.checkGeometry` | `checkGeometry(opts: CheckGeometryOptions): Promise<OpResult<GeometryCheckReport>>` | read | no | `workspace.validators.checkGeometry` Supply a native layer and optional snapshot. |
| `mapshaper.intersectionPointsLayer` | `intersectionPointsLayer(opts: IntersectionPointsLayerOptions): Promise<OpResult>` | document+selection | yes | `operations.run(geometry.intersections)` |
| `mapshaper.mergeSelected` | `mergeSelected(options?: MergeSelectedOptions): Promise<OpResult>` | document+selection | yes | `mutation.advanced → mergeSelected` |
| `mapshaper.splitSelected` | `splitSelected(options: SplitSelectedOptions): Promise<OpResult<SplitSelectedResult>>` | document+selection | yes | `mutation.advanced → splitSelected` |
| `mapshaper.reshapeSelected` | `reshapeSelected(options: ReshapeSelectedOptions): Promise<OpResult<ReshapeSelectedResult>>` | document | yes | `mutation.advanced → reshapeSelected` |
| `mapshaper.autoCompletePolygon` | `autoCompletePolygon( options: AutoCompletePolygonOptions, ): Promise<OpResult<AutoCompletePolygonResult>>` | document | yes | `mutation.advanced → autoCompletePolygon` |
| `mapshaper.addRing` | `addRing(options: AddRingOptions): Promise<OpResult<void>>` | document | yes | `mutation.advanced → addRing` |
| `mapshaper.deleteRing` | `deleteRing(options: DeleteRingOptions): Promise<OpResult<void>>` | document | yes | `mutation.advanced → deleteRing` |
| `mapshaper.fillRing` | `fillRing(options: FillRingOptions): Promise<OpResult<void>>` | document | yes | `mutation.advanced → fillRing` |
| `mapshaper.addPart` | `addPart(options: AddPartOptions): Promise<OpResult<void>>` | document+selection | yes | `mutation.advanced → addPart` |
| `mapshaper.deletePart` | `deletePart(options: DeletePartOptions): Promise<OpResult<void>>` | document+selection | yes | `mutation.advanced → deletePart` |
| `attributes.setFeatureProperty` | `setFeatureProperty(ref: FeatureRef, key: string, value: unknown): OpResult` | document | yes | `map.attributes.update` Use a one-field patch. |
| `attributes.setFeatureProperties` | `setFeatureProperties(ref: FeatureRef, props: Record<string, unknown>): OpResult` | document | yes | `map.attributes.update` Supply a patch keyed by field name. |
| `attributes.addField` | `addField(opts: { source: string; target: string; field: string; defaultValue?: unknown; }): OpResult` | document | yes | `mutation.apply → field.add` |
| `attributes.removeField` | `removeField(opts: { source: string; target: string; field: string }): OpResult` | document | yes | `mutation.apply → field.remove` |
| `attributes.renameField` | `renameField(opts: { source: string; target: string; from: string; to: string }): OpResult` | document | yes | `mutation.apply → field.rename` |
| `edit.splitSharedNode` | `splitSharedNode(ref: FeatureRef, vertexId: number): number[] \| null` | document | yes | `map.editing.beginVertex` Request detach and move the vertex. Coincident splits alone are a no-op. |
| `edit.translateSelected` | `translateSelected(dx: number, dy: number): OpResult` | document | yes | `mutation.advanced → moveSelected` Use native dataset coordinates. |
| `edit.rotateSelected` | `rotateSelected(angleDegrees: number, origin?: [number, number]): OpResult` | document | yes | `mutation.advanced → rotateSelected` Specify the anchor and clockwise angle in degrees. |
| `edit.scaleSelected` | `scaleSelected(sx: number, sy?: number, origin?: [number, number]): OpResult` | document | yes | `mutation.advanced → scaleSelected` Specify the anchor and positive scale factor. |
| `layers.addLayer` | `public addLayer(layer: LayerSpecification, before?: string): void` | document | no | `map.addLayer` |
| `layers.removeLayer` | `public removeLayer(id: string): void` | document | no | `map.removeLayer` |
| `layers.getLayer` | `public getLayer(id: string): LayerSpecification \| undefined` | read | no | `map.getLayer` |
| `layers.getLayers` | `public getLayers(): readonly LayerSpecification[]` | read | no | `map.getLayers` |
| `layers.getRenderedLayers` | `public getRenderedLayers(): readonly LayerSpecification[]` | read | no | `map.getLayers` Filter map layer specifications for your UI. Use queryRenderedFeatures for actual hits. |
| `layers.setLayerVisibility` | `public setLayerVisibility(id: string, visibility: 'visible' \| 'none'): void` | document | no | `map.setLayerVisibility` |
| `layers.setPaintProperty` | `public setPaintProperty(id: string, name: string, value: unknown): void` | document | no | `map.setPaintProperty` |
| `layers.setLayerSymbol` | `public setLayerSymbol(id: string, symbol: SymbolStyle \| null): void` | document | no | `map.setSymbol` |
| `layers.removeLayerSymbol` | `public removeLayerSymbol(id: string): void` | document | no | `map.setSymbol` Omit the symbol argument. |
| `layers.setSymbolLayoutProperty` | `public setSymbolLayoutProperty<K extends keyof SymbolLayout>( id: string, name: K, value: SymbolLayout[K] \| null, ): void` | document | no | `map.setSymbol` Update the symbol specification and pass the complete value. |
| `layers.setSymbolPaintProperty` | `public setSymbolPaintProperty<K extends keyof SymbolPaint>( id: string, name: K, value: SymbolPaint[K] \| null, ): void` | document | no | `map.setSymbol` Update the symbol specification and pass the complete value. |
| `layers.setLayerIcon` | `public setLayerIcon(id: string, options: IconOptions \| null): void` | document | no | `map.applyStyle` Supply a complete layer style with an icon. |
| `layers.setLayerLabel` | `public setLayerLabel(id: string, options: LabelOptions \| null): void` | document | no | `map.setLabel` |
| `layers.setFilter` | `public setFilter(id: string, expression: StyleExpression \| null): void` | document | no | `map.setFilter` |
| `layers.getFilter` | `public getFilter(id: string): StyleExpression \| undefined` | read | no | `map.getFilter` |
| `layers.moveLayer` | `public moveLayer(id: string, beforeId?: string): void` | document | no | `map.moveLayer` |
| `source.createLayer` | `public async createLayer( id: string, options: CreateLayerOptions, ): Promise<ConcreteTopologySource>` | document+selection+view | no | `map.addSource` Import features into a new vector source and add a map layer referencing its native layer. |
| `source.removeSource` | `public removeSource(id: string): void` | document+selection | no | `map.removeSource` |
| `source.getSource` | `public getSource(id: string): TopologySource \| undefined` | read | no | `map.getSource` |
| `projection.setCRS` | `public setCRS(crs: string): void` | document+view | no | `map.setDisplayCRS` Changes the view. Use sources.declareCRS for storage metadata and geometry.reproject for coordinate conversion. |
| `projection.reproject` | `public async reproject(targetCrs: string): Promise<void>` | document+view | yes | `operations.run(geometry.reproject)` Select a layer and a supported CRS. Default publication creates a new source. |
| `view.getCRS` | `public getCRS(): string` | read | no | `map.getDisplayCRS` Read the source descriptor for its storage CRS. |
| `view.setGeometryLod` | `public setGeometryLod(options: MapOptions['geometryLod'] = false): void` | view | no | `map.setGeometryLod` |
| `view.setScreenPathFiltering` | `public setScreenPathFiltering(enabled = false): void` | view | no | `map.setScreenPathFiltering` |
| `view.getCenter` | `public getCenter(): [number, number]` | read | no | `map.getCenter` |
| `view.getZoom` | `public getZoom(): number` | read | no | `map.getZoom` |
| `view.getTransform` | `public getTransform(): AffineTransform` | read | no | `map.getCamera` Use project and unproject for coordinate conversion. |
| `view.getExtent` | `public getExtent(): Bounds` | read | no | `map.getExtent` |
| `view.reset` | `public reset(): void` | view | no | `map.resetView` |
| `view.zoomIn` | `public zoomIn(): void` | view | no | `map.jumpTo` Derive a complete camera from getCamera. Scale is a multiplier, not a tile level. |
| `view.zoomOut` | `public zoomOut(): void` | view | no | `map.jumpTo` Derive a complete camera from getCamera. Scale is a multiplier, not a tile level. |
| `view.jumpTo` | `public jumpTo(o: CameraOptions): this` | view | no | `map.jumpTo` Supply a complete camera with center and scale. |
| `view.setCenter` | `public setCenter(center: [number, number]): this` | view | no | `map.jumpTo` Derive a complete camera from getCamera. Scale is a multiplier, not a tile level. |
| `view.setZoom` | `public setZoom(zoom: number): this` | view | no | `map.jumpTo` Derive a complete camera from getCamera. Scale is a multiplier, not a tile level. |
| `view.easeTo` | `public easeTo(o: CameraOptions & AnimationOptions): this` | view | no | `map.easeTo` |
| `view.panTo` | `public panTo(center: [number, number], o: AnimationOptions = {}): this` | view | no | `map.easeTo` Resolve the target camera in the view CRS. |
| `view.panBy` | `public panBy(offset: [number, number], o: AnimationOptions = {}): this` | view | no | `map.easeTo` Resolve the target camera in the view CRS. |
| `view.zoomTo` | `public zoomTo(zoom: number, o: AnimationOptions = {}): this` | view | no | `map.easeTo` Resolve the target camera in the view CRS. |
| `view.flyTo` | `public flyTo(o: FlyToOptions): this` | view | no | `map.flyTo` |
| `view.stop` | `public stop(): this` | view | no | `map.stop` |
| `view.project` | `public project(x: number, y: number): [number, number]` | read | no | `map.project` |
| `view.unproject` | `public unproject(px: number, py: number): [number, number]` | read | no | `map.unproject` |
| `selection.setHighlightedFeatures` | `public setHighlightedFeatures( features: Array<QueriedFeature \| FeatureRef>, style?: HighlightStyle, ): void` | selection | no | `map.highlight.set` |
| `selection.clearHighlightedFeatures` | `public clearHighlightedFeatures(): void` | selection | no | `map.highlight.clear` |
| `selection.setHighlightStyle` | `public setHighlightStyle(style: HighlightStyle): void` | selection | no | `map.highlight.setStyle` |
| `selection.select` | `public select(features: ReadonlyArray<FeatureRef>, options?: { mode?: SelectMode }): void` | selection | no | `map.selection.set` Pass stable feature references. |
| `selection.deselect` | `public deselect(features: ReadonlyArray<FeatureRef>): void` | selection | no | `map.selection.set` Remove the chosen references from getAll and replace the set. |
| `selection.clearSelection` | `public clearSelection(): void` | selection | no | `map.selection.clear` |
| `selection.getSelection` | `public getSelection(): FeatureRef[]` | read | no | `map.selection.getAll` |
| `selection.isSelected` | `public isSelected(feature: FeatureRef): boolean` | read | no | `map.selection.has` |
| `history.undo` | `public undo(): boolean` | document+selection+view | no | `map.undoAsync` |
| `history.redo` | `public redo(): boolean` | document+selection+view | yes | `map.redoAsync` |
| `history.canUndo` | `public canUndo(): boolean` | read | no | `map.canUndo` |
| `history.canRedo` | `public canRedo(): boolean` | read | no | `map.canRedo` |
| `history.clearHistory` | `public clearHistory(): void` | document | no | `map.history.clear` |
| `query.queryFeatures` | `public queryFeatures( geometryOrOptions?: \| [number, number] \| [[number, number], [number, number]] \| QueryFeaturesOptions, options?: QueryFeaturesOptions, ): QueriedFeature[]` | read | no | `map.queryRenderedFeatures` Screen positions use CSS pixels. Use workspace.query.features for a data-space region. |

## Map client

The factory is listed separately from the 93 instance methods, 24 getters and two fields. Each replacement names a public destination. Review its current types before changing a call. In particular, an asynchronous operation may replace a synchronous method, and a service can be absent in a smaller preset.

| Kind | Former signature | New entry and differences |
| --- | --- | --- |
| property | `readonly ctx: Context` | `map.ctx` Use only in a trusted host. UI code should receive bound services. |
| property | `readonly ready: Promise<this>` | `map.ready` Resolves when the local plugin set is ready. |
| static | `static async create(options: EmapOptions = {}): Promise<Emap>` | `createEditor` Await factory readiness. Pass the container explicitly. |
| method | `getRenderer(): RendererBackend \| null` | `map.getRenderer` |
| getter | `get controls(): ControlsContract` | `map.addControl` Own controls by instance and release them with removeControl. |
| getter | `get capabilities(): CapabilityRegistryContract` | `map.operations` Discover the installed workspace operations. Use the /ai entry to project a host-controlled tool list. |
| getter | `get formats(): FormatRegistryContract` | `/data vectorFormatPlugin` Install a codec with the data preset, before loading its inputs. |
| method | `override fire(...args: MapBusEventArgs): this / override fire<Name extends string, Payload = unknown>( type: Name & Exclude<NoInfer<Name>, ReservedMapEventName>, data?: Payload, ): this` | `/runtime emitLocal` Plugin events only. The catalog publishes its own commit receipts. |
| method | `remove(): void` | `map.dispose` Await owned resources. Dispose a borrowed workspace separately. |
| method | `async dispose(): Promise<void>` | `map.dispose` |
| getter | `get layers(): LayerRegistry` | `map.sources.getSource` Call getLayers on the source for native layers. Map layers are separate. |
| getter | `get features(): FeatureAccessor` | `map.features` |
| method | `public cancelWorkerJobs(): void` | `OperationTask.cancel` Only cancel jobs your host submitted. Pass AbortSignal to individual reads. |
| method | `public setExpressionPolicy(policy: ExpressionEvaluationPolicy): void` | `host` Free-form JavaScript expressions are retired. Use RowExpression and a trusted host policy. |
| method | `public getExpressionPolicy(): ExpressionEvaluationPolicy` | `host` Free-form JavaScript expressions are retired. Use RowExpression and a trusted host policy. |
| method | `override on<Name extends keyof MapEvents>( type: Name, listener: (event: MapEvents[Name]) => void, ): this / override on<Name extends string, Payload = Record<string, unknown>>( type: SupportedEventName<Name>, listener: (event: MapEvent<Name, Payload>) => void, ): this / override on<Name extends FeatureEventName>( type: Name, filter: FeatureEventFilter, listener: (event: MapEvents[Name]) => void, ): this` | `map.on` Use the returned unsubscribe function and filter feature references in the handler. |
| method | `override off<Name extends keyof MapEvents>( type: Name, listener: (event: MapEvents[Name]) => void, ): this / override off<Name extends string, Payload = Record<string, unknown>>( type: SupportedEventName<Name>, listener: (event: MapEvent<Name, Payload>) => void, ): this` | `map.off` |
| method | `override once<Name extends keyof MapEvents>( type: Name, listener: (event: MapEvents[Name]) => void, ): this / override once<Name extends string, Payload = Record<string, unknown>>( type: SupportedEventName<Name>, listener: (event: MapEvent<Name, Payload>) => void, ): this / override once<Name extends FeatureEventName>( type: Name, filter: FeatureEventFilter, listener: (event: MapEvents[Name]) => void, ): this` | `map.once` The returned unsubscribe function cancels a pending listener. |
| method | `public getCanvasContainer(): HTMLElement` | `map.getContainer` The host owns this element. Renderer surfaces are private. |
| method | `public getEditMode(): EditMode` | `map.interactions.active` |
| method | `public setEditMode(mode: EditMode): void` | `map.interactions.activate` Use acquire for a temporary tool and release its handle. |
| method | `public setEditVertexState(state: EditVertexState): void` | `map.editing.preview` Begin a vertex session first. The coordinate stays private to the map until finish. |
| method | `public clearEditVertexState(): void` | `map.editing.cancel` |
| method | `public setEditDrawState(state: DrawOverlayState): void` | `map.editing.setTarget` Choose a native layer and acquire draw. Keep custom sketch presentation in the host. |
| method | `public clearEditDrawState(): void` | `map.editing.cancel` |
| method | `public setEditMeasurementState(state: MeasurementOverlayState): void` | `map.measure.add` Install the measurement plugin on this map. |
| method | `public clearEditMeasurementState(): void` | `map.measure.clear` |
| method | `public async preflightSource(request: SourceLoadRequest): Promise<SourcePreflightResult> / public async preflightSource( draft: SourceLoadDraft, answers: SourceLoadAnswers, ): Promise<SourcePreflightResult>` | `map.sources.preflightSource` |
| method | `public async addSource( id: string, source: TopologySource, answers: SourceLoadAnswers = {}, ): Promise<void>` | `map.addSource` |
| method | `public async createLayer( id: string, options: CreateLayerOptions, ): Promise<ConcreteTopologySource>` | `map.addSource` Import features into a new vector source and add a map layer referencing its native layer. |
| method | `public async confirmSource(plan: ReadySourceLoadPlan): Promise<void>` | `map.sources.confirmSource` Use the short-lived plan from preflightSource or resumeSource. |
| method | `public removeSource(id: string): void` | `map.removeSource` |
| method | `public getSource(id: string): TopologySource \| undefined` | `map.getSource` |
| method | `public async exportSnapshot(opts: ExportSnapshotOptions = {}): Promise<Blob>` | `workspace.snapshot.capture` Capture the data once and call map.snapshot.capture per window. These are separate versioned records. |
| method | `public async loadSnapshot( input: Blob \| Uint8Array \| ArrayBuffer, opts: LoadSnapshotOptions = {}, ): Promise<string[]>` | `workspace.snapshot.restore` Restore data first and map.snapshot.restore second. Convert old projects outside this SDK. |
| method | `public addLayer(layer: LayerSpecification, before?: string): void` | `map.addLayer` |
| method | `public removeLayer(id: string): void` | `map.removeLayer` |
| method | `public getLayer(id: string): LayerSpecification \| undefined` | `map.getLayer` |
| method | `public getLayers(): readonly LayerSpecification[]` | `map.getLayers` |
| method | `public getRenderedLayers(): readonly LayerSpecification[]` | `map.getLayers` Filter map layer specifications for your UI. Use queryRenderedFeatures for actual hits. |
| method | `public setLayerVisibility(id: string, visibility: 'visible' \| 'none'): void` | `map.setLayerVisibility` |
| method | `public setPaintProperty(id: string, name: string, value: unknown): void` | `map.setPaintProperty` |
| method | `public setLayerIcon(id: string, options: IconOptions \| null): void` | `map.applyStyle` Supply a complete layer style with an icon. |
| method | `public setLayerSymbol(id: string, symbol: SymbolStyle \| null): void` | `map.setSymbol` |
| method | `public removeLayerSymbol(id: string): void` | `map.setSymbol` Omit the symbol argument. |
| method | `public setSymbolLayoutProperty<K extends keyof SymbolLayout>( id: string, name: K, value: SymbolLayout[K] \| null, ): void` | `map.setSymbol` Update the symbol specification and pass the complete value. |
| method | `public setSymbolPaintProperty<K extends keyof SymbolPaint>( id: string, name: K, value: SymbolPaint[K] \| null, ): void` | `map.setSymbol` Update the symbol specification and pass the complete value. |
| method | `public setLayerLabel(id: string, options: LabelOptions \| null): void` | `map.setLabel` |
| method | `public setFilter(id: string, expression: StyleExpression \| null): void` | `map.setFilter` |
| method | `public getFilter(id: string): StyleExpression \| undefined` | `map.getFilter` |
| method | `public moveLayer(id: string, beforeId?: string): void` | `map.moveLayer` |
| method | `public getCRS(): string` | `map.getDisplayCRS` Read the source descriptor for its storage CRS. |
| method | `public setGeometryLod(options?: EmapOptions['geometryLod']): void` | `map.setGeometryLod` |
| method | `public setScreenPathFiltering(enabled = false): void` | `map.setScreenPathFiltering` |
| method | `public setCRS(crs: string): void` | `map.setDisplayCRS` Changes the view. Use sources.declareCRS for storage metadata and geometry.reproject for coordinate conversion. |
| method | `public async reproject(targetCrs: string): Promise<void>` | `operations.run(geometry.reproject)` Select a layer and a supported CRS. Default publication creates a new source. |
| method | `public getCenter(): [number, number]` | `map.getCenter` |
| method | `public getZoom(): number` | `map.getZoom` |
| method | `public async getScaleMetrics( options: GetScaleMetricsOptions = {}, ): Promise<ScaleViewMetrics \| null>` | `map.getScaleMetrics` |
| method | `public getTransform(): AffineTransform` | `map.getCamera` Use project and unproject for coordinate conversion. |
| method | `public getExtent(): Bounds` | `map.getExtent` |
| method | `public setExtent(bounds: Bounds): void` | `map.setExtent` |
| method | `public reset(): void` | `map.resetView` |
| method | `public addControl(control: Control, position: ControlPosition = 'top-left'): Promise<void>` | `map.addControl` |
| method | `public removeControl(control: Control): Promise<void>` | `map.removeControl` |
| method | `public zoomIn(): void` | `map.jumpTo` Derive a complete camera from getCamera. Scale is a multiplier, not a tile level. |
| method | `public zoomOut(): void` | `map.jumpTo` Derive a complete camera from getCamera. Scale is a multiplier, not a tile level. |
| method | `public jumpTo(o: CameraOptions): this` | `map.jumpTo` Supply a complete camera with center and scale. |
| method | `public setCenter(center: [number, number]): this` | `map.jumpTo` Derive a complete camera from getCamera. Scale is a multiplier, not a tile level. |
| method | `public setZoom(zoom: number): this` | `map.jumpTo` Derive a complete camera from getCamera. Scale is a multiplier, not a tile level. |
| method | `public easeTo(o: CameraOptions & AnimationOptions): this` | `map.easeTo` |
| method | `public panTo(center: [number, number], o: AnimationOptions = {}): this` | `map.easeTo` Resolve the target camera in the view CRS. |
| method | `public panBy(offset: [number, number], o: AnimationOptions = {}): this` | `map.easeTo` Resolve the target camera in the view CRS. |
| method | `public zoomTo(zoom: number, o: AnimationOptions = {}): this` | `map.easeTo` Resolve the target camera in the view CRS. |
| method | `public flyTo(o: FlyToOptions): this` | `map.flyTo` |
| method | `public fitBounds(b: import('../../domain/geo/bounds').Bounds, o: FitBoundsOptions = {}): this` | `map.fitBounds` |
| method | `public stop(): this` | `map.stop` |
| method | `public render(req?: RenderRequest): void` | `map.rendering.requestRender` Coalesces requests on a frame. |
| method | `public project(x: number, y: number): [number, number]` | `map.project` |
| method | `public unproject(px: number, py: number): [number, number]` | `map.unproject` |
| method | `public resize(): void` | `map.resize` |
| method | `public queryFeatures( geometryOrOptions?: \| [number, number] \| [[number, number], [number, number]] \| QueryFeaturesOptions, options?: QueryFeaturesOptions, ): QueriedFeature[]` | `map.queryRenderedFeatures` Screen positions use CSS pixels. Use workspace.query.features for a data-space region. |
| method | `public prebuildSpatialIndex(sourceId?: string): void` | `workspace.indexes.prebuild` |
| method | `public clearSpatialIndex(sourceId?: string): void` | `workspace.indexes.clear` Requires manage permission on all owners. |
| method | `public setHighlightedFeatures( features: Array<QueriedFeature \| FeatureRef>, style?: HighlightStyle, ): void` | `map.highlight.set` |
| method | `public clearHighlightedFeatures(): void` | `map.highlight.clear` |
| method | `public setHighlightStyle(style: HighlightStyle): void` | `map.highlight.setStyle` |
| method | `public select( features: ReadonlyArray<FeatureRef>, options?: { mode?: SelectMode; }, ): void` | `map.selection.set` Pass stable feature references. |
| method | `public deselect(features: ReadonlyArray<FeatureRef>): void` | `map.selection.set` Remove the chosen references from getAll and replace the set. |
| method | `public clearSelection(): void` | `map.selection.clear` |
| method | `public getSelection(): FeatureRef[]` | `map.selection.getAll` |
| method | `public isSelected(feature: FeatureRef): boolean` | `map.selection.has` |
| method | `public deleteSelected(): boolean` | `map.editing.deleteSelected` |
| method | `public pushCommand(cmd: EditCommand): void` | `map.mutation.apply` Submit a validated ChangeSet. Hosts cannot push arbitrary history callbacks. |
| method | `public undo(): boolean` | `map.undoAsync` |
| method | `public redo(): boolean` | `map.redoAsync` |
| method | `public canUndo(): boolean` | `map.canUndo` |
| method | `public canRedo(): boolean` | `map.canRedo` |
| method | `public clearHistory(): void` | `map.history.clear` |
| method | `public beginTransaction(): Transaction` | `map.mutation.begin` Stage typed changes. Commit once or roll back. |
| method | `public bindHistoryShortcuts(target?: HTMLElement): () => void` | `host` The focused editor already handles undo and redo. Avoid a second window listener. |
| getter | `get ops(): Pick<MapshaperOps, keyof MapshaperOps>` | `map.operations` Install analysis and compute for analytical commands. Basic editing only requires mutation. |
| getter | `get editSession(): Pick<EditSessions, keyof EditSessions>` | `map.editing` |
| getter | `get attributes(): Pick<AttributeOps, keyof AttributeOps>` | `map.attributes` |
| getter | `get validators(): ValidatorRegistry` | `workspace.validators` |
| getter | `get mapLibreServices(): MapLibreServiceManager` | `/maplibre createMapLibreServiceManager` Install mapLibreBasemapPlugin for an attached basemap. |
| getter | `get dragPan(): Handler<DragPanOptions>` | `map.interactions.enable` Navigation tool ID pan. |
| getter | `get scrollZoom(): Handler<ScrollZoomOptions>` | `map.interactions.enable` Navigation tool ID wheel. |
| getter | `get clickSelect(): Handler<SelectHandlerOptions>` | `map.interactions.acquire` Acquire select and release the handle when the panel closes. |
| getter | `get boxSelect(): Handler<BoxSelectHandlerOptions>` | `map.interactions.acquire` Acquire box and release the handle when the panel closes. |
| getter | `get lassoSelect(): Handler<LassoSelectHandlerOptions>` | `map.interactions.acquire` Acquire lasso and release the handle when the panel closes. |
| getter | `get vertexEdit(): Handler<VertexEditOptions>` | `map.interactions.acquire` Acquire vertex and release the handle when the panel closes. |
| getter | `get drawFeature(): Handler<DrawFeatureOptions>` | `map.interactions.acquire` Acquire draw and release the handle when the panel closes. |
| getter | `get splitFeature(): Handler<SplitFeatureOptions>` | `mutation.advanced → splitSelected` |
| getter | `get reshapeFeature(): Handler<ReshapeFeatureOptions>` | `mutation.advanced → reshapeSelected` |
| getter | `get autoCompletePolygon(): Handler<ReshapeFeatureOptions>` | `mutation.advanced → autoCompletePolygon` |
| getter | `get ringEdit(): Handler<RingEditOptions>` | `map.editing.advanced` Select addRing, deleteRing or fillRing. |
| getter | `get partEdit(): Handler<PartEditOptions>` | `map.editing.advanced` Select addPart or deletePart. |
| getter | `get measure(): Pick<MeasureHandler, keyof MeasureHandler>` | `map.measure` |
| getter | `get transformFeature(): Handler<TransformFeatureOptions>` | `map.editing.advanced` Move, rotate or scale explicit feature IDs in a native layer. |
