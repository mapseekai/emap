# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.19.1] - 2027-01-02

Upgrade from 0.19.0 with `npm install @mapseekai/emap@0.19.1`. No application
code changes are required. Deploy the updated bundles and Workers together.

### Fixed

- Consumers no longer install `mproj` or its deprecated `geographiclib@1.48.0`
  dependency. Bundled projections now use `geographiclib-geodesic` for
  ellipsoidal azimuthal equidistant calculations.

## [0.19.0] - 2027-01-02

Applications upgrading from `0.18.x` should review the
[migration inventory](docs/migration.md) before replacing the dependency.

### Breaking changes

- The SDK now has separate runtime, workspace, viewer and editor entry points.
  Hosts that used string presets, provider barrels or the editable Mapshaper
  source facade need to [migrate to the workspace API](docs/integration.md).
- Data references use a source ID, a native layer ID and a stable feature ID.
  Display layers and cameras belong to individual maps. Editors share committed
  data through the workspace.
- Use the mutation service for atomic edits, the operation registry for named
  analyses and separate workspace and map snapshots for durable projects.
  Old application archives require an explicit migration or a fresh import.
- Optional display, persistence, collaboration, analysis, compute and format
  adapters have distinct imports. Ship the worker and vendor assets from the
  same release as the host library.
- The ESM Arrow adapter now uses the host's `apache-arrow@^17` peer. Exchange
  IPC bytes between distinct Arrow installations. The standalone Mapshaper
  bundle keeps codecs and projection aliases private to the vendor module.
- Hosts using optional adapters should update MapLibre GL to `^6.23.1` and
  parquet-wasm to `^0.9.0`. Deploy the standalone `maplibre-gl-worker.mjs`
  from this build. Remove the old shared module from asset copy steps.

### Fixed

- DuckDB spatial extension loading supports explicit extension URLs and
  custom repositories. See the [integration guide](docs/integration.md).
- WebGL2 and WebGPU restore the rendered scene on the first recovered frame.
- GPU rendering isolates texture samplers across layers, accounts for windowed
  inputs and geometry packets in memory budgets, and preserves displayed picks
  while GPU geometry preparation is in flight.

### Added

- Source preflight, access-aware commit events, versioned reads, bounded undo,
  cancellable operations and per-instance tool activation.
- Packed native geometry columns, shared arc and node indexes, incremental
  display updates and a headless reader with no map initialization.
- A clean-package consumer check with independent tile, GeoTIFF and shared
  boundary scenarios.

### Performance

- During a vertex drag the preview updates the proposed coordinate and
  overlay. On release the editor checks the source revision and permissions
  before committing a changed position. See the [known release latency
  limits](docs/integration.md#known-performance-limits-when-releasing-a-vertex)
  for Canvas2D and WebGPU.
- Canvas2D updates the affected area of eligible native line and polygon layers
  when a vertex move commits. For opaque polygon fills the next frame can
  reuse the painted area after checking the view, layers and index versions.
  Complex scenes still use the regular frame redraw. Empty edit and region
  overlays skip redundant redraws when their dimensions are unchanged.
- WebGPU discards multisample color data after resolving the frame. WebGL2
  skips blending for opaque, solid polygon fills. Translucent fills keep
  their original blending behavior.
- Completion probes now use WebGPU queue notifications and nonblocking WebGL2
  fence checks. They can finish between animation frames and stop when the
  rendering device is replaced or disposed.

## [0.18.0] - 2026-12-16

### Changed

- Upgrade the native Cordis runtime to 4.0.0-rc.15. Register components with
  `ctx.use()` and keep the returned fiber if you need to restart or dispose
  it. Awaiting the fiber waits for the component to settle and returns its
  class instance when it has one. After restarting a fiber, await it again.
  Use `settleContext()` to wait for dependent components as well.
- Update imports from eMAP to use `Component` in place of `Plugin`,
  `FiberError` in place of `CordisError`, and `EffectMetadata` in place
  of `EffectMeta`. The last two exports are available in
  `@mapseekai/emap/context`.
- Use Tasklane 0.2.0 for eMAP-managed Web Workers. The Worker wire protocol
  remains version 7.

## [0.17.1] - 2026-12-13

### Fixed

- Redraw visible polygon fills and outlines together after deleting features
  in large layers. Zoomed-in views with few visible polygons skip the full
  layer rebuild on delete, undo and redo. Small pans reuse the same geometry.

## [0.17.0] - 2026-12-13

### Changed

- TypeScript now treats layers returned by `LayerRegistry.resolve()` as
  read-only views. Apply edits through the map's editing APIs so they can be
  undone and redone.
- Map and control events now check payloads against the event name. Remove
  explicit `fire<Payload>()` type arguments and let the event name select the
  payload. Register custom events in `EmapEventMap` for typed listeners.
- Custom cache providers must implement the query and invalidation operations
  required by the built-in services. Custom Mapshaper adapters should handle
  `proj` in the existing `runOnDatasetParsed` entry point.

### Fixed

- Preserve source ownership, transaction limits, projection and undo history
  when workspace services restart. Reject writes if the active view and
  workspace disagree about the coordinate system.
- Keep geometry and attributes aligned when deleting features from indexed
  or copy-on-read tables. Reject unsupported edits before changing any layer.
- Preserve coordinates for equivalent prime meridians and handle quoted
  degree-minute-second targets. Reject invalid offsets and blank targets.
- Report geometry and transaction errors consistently when editing rings,
  parts and lines. Keep EPSG labels intact during worker transforms.
- Clean up control subscriptions and interaction state on removal or restart.
  Avoid reentrant rendering when a filter fails.
- Apply consistent raster budgets across tile sizes, use indexed attribute
  tables in DuckDB overlays and retain GPU timing failure details.

## [0.16.5] - 2026-12-09

### Fixed

- Rebuild affected geometry chunks when dense overlapping layers exceed the
  vertex drag preview budget. Reuse other chunks and queue the latest pointer
  position while the current frame is prepared.
- Keep the previous complete frame visible during vertex undo and redo until
  the new frame is ready.

## [0.16.4] - 2026-12-09

### Fixed

- Keep remaining polygons visible while GPU geometry is rebuilt after a deletion.
- Update only the area swept by dragged vertices when supported, preserving
  layer blending and showing the final position even when the native preview
  is busy.

## [0.16.3] - 2026-12-09

### Fixed

- Keep polygon geometry visible throughout vertex drags and release.
- Apply the final pointer displacement to batch vertex moves so undo restores
  the starting positions and redo reapplies the move.

## [0.16.2] - 2026-12-08

### Added

- Configure the radius and color of hovered vertex markers through
  `map.vertexEdit.setOptions()`. Pass `null` to restore either default.

### Changed

- Increase the default hover radius for existing vertices from 6 to 8 CSS
  pixels, without changing insertion markers or snapping.

## [0.16.1] - 2026-12-08

### Fixed

- Initialize EPSG:4326 before the first export in a browser session. GeoJSON can
  export immediately, and WGS84 Shapefile exports include their `.prj` file.

## [0.16.0] - 2026-12-08

### Changed

- Picks and `FeatureRef.layer` now use native sublayer UUIDs. Read the UUID with
  `map.getSource(sourceId)?.getLayers()[i]?.id` and the display name from `name`.
  Use `map.layers.resolve(sourceId, { name })` for a unique name lookup.
- Native labels and measurement readouts load MapLibre SDF glyph PBF ranges.
  Replace the MSDF Worker and outline font options with an HTTP(S) `glyphs`
  template. Use `defaultFontStack`, `symbol.layout['text-font']`, or
  `label.fontStack` to select a stack published by the service.
  [Configure online glyphs](docs/symbols-and-labels.md#在线字形与字体选择)
- Obtain transactions through `map.beginTransaction()` and import `Transaction`
  as a type. For custom events, pass a typed callback or supply the event name and
  payload type to `on`, `once`, and `off`.

### Fixed

- Rebind edited default styles after a same-name data refresh. Resolve names
  against participating sources when querying visible layers.
- Use native layer UUIDs in example layer controls so mixed-geometry files with
  shared layer names can be styled, queried, and edited.
- Accept UUID-shaped names in raw GeoArrow and GeoParquet exports.
- Match MapLibre's default JSON request header for hosted styles. Fall back to
  the map's glyph endpoint when a style supplies an unsupported template.
- Set a deadline for glyph range requests and retry expired failures for labels
  in the current view.

## [0.15.0] - 2026-10-21

### Added

- Add per-operation Mapshaper cancellation with `map.ops.withSignal(signal)` and
  task-specific Worker cancellation, plus optional signals for DuckDB operations,
  pipelines, and direct connection queries. Settlement waits for physical Worker
  execution and query resource cleanup before retrying with a fresh controller.

### Fixed

- Normalize newly drawn polygon winding so clipping and hole tools retain valid
  shells, holes, and islands. Reject orphan rings at Arrow conversion instead of
  silently returning empty geometry. Existing wrong-winding data requires explicit
  `cleanLayer({ rewind: true, onlyArcs: true, noArcDissolve: true, allowEmpty: true,
  noSnap: true })` with the desired source and target; no automatic migration runs.
- Keep cancellation active through Worker result decoding, release DuckDB's unread
  remote streams without losing connection or transaction state, and preserve the
  cancellation reason across CRS alignment and empty-input paths.
- Isolate task cancellation from siblings and later runs, retain cleanup failures,
  and release signal listeners after settlement on all supported browsers.
- Keep WebKit Worker Blob URLs alive through initialization.

### Build

- Preserve type-lint diagnostic assertions under CI's immutable-program inference;
  update example browser coverage and development dependency security patches.
- Reuse the browser-patched Mapshaper vendor in the DuckDB ESM entry so browser
  pre-bundlers can import its published APIs without activating Node require helpers.

### Compatibility

- Existing calls without a signal remain valid. Synchronous main-thread algorithms,
  copying and packing cannot be preempted; shared runtime initialization is also not
  cancelled by an individual operation. Safari/WebGPU retains the existing deferred
  acceptance scope.

## [0.14.3] - 2026-10-19

### Fixed

- Validate selection snapshots before restoring state and reject invalid feature IDs.
- Report asynchronous after-commit validation errors and preserve DuckDB initialization
  failures during disposal.
- Validate AI capability summaries and retain default Worker pool sizes when optional
  configuration values are undefined.

### Build

- Add type-aware linting and dedicated test, documentation, and tooling type checks;
  update source, examples, and test fixtures to satisfy the stricter contracts.
- Upgrade luma.gl to 10.0.0-alpha.4 and pin fflate to 0.8.3.
- Install Firefox and WebKit before checking an existing system Chrome installation.
- Update documentation toolchain dependencies to fix newly blocking audit advisories.

## [0.14.2] - 2026-10-05

### Fixed

- Recover live GPU navigation during continuous interaction after a slow or stale
  sample, using bounded recovery draws while retaining protection for busy GPU queues.
- Separate CPU and observed queue pressure from asynchronous completion latency;
  invalidate navigation samples when render content changes and clean up probes on teardown.
- Cover navigation recovery with 199 labeled points and 20 hidden layers across
  Canvas2D, WebGL2, and WebGPU.

## [0.14.1] - 2026-10-04

### Fixed

- Skip empty spatial bins during geometry preparation to avoid unnecessary timer delays.
- Run the complete GitHub release gate on a hosted macOS 15 runner with Metal,
  covering Chrome and Firefox WebGPU plus WebGL2 in all three browsers.
- Check GPU texture and canvas pixel readback before the complete release gate,
  using the functional tests' browser options. GitHub Releases trigger verified npm publication.

## [0.14.0] - 2026-10-03

### Documentation

- Describe supported map, data, editing, and plugin capabilities through practical
  workflows in the bilingual guides, with explicit configuration and host responsibilities.
- Improve navigation between [installation](https://mapseekai.github.io/mapseekai/emap/getting-started/installation),
  [the first map](https://mapseekai.github.io/mapseekai/emap/getting-started/quick-start),
  [concepts](https://mapseekai.github.io/mapseekai/emap/concepts/overview), API references, and runnable examples.

### Release scope

- The formal map now defaults to WebGL2. Existing hosts can explicitly select
  `renderer: 'canvas2d'`; GPU creation failures reject, and hosts control fallback explicitly.
- Chrome and Firefox validate Canvas2D, WebGL2 and WebGPU. Playwright WebKit
  validates Canvas2D and WebGL2. These combinations define the release compatibility
  claim; the release owner deferred Safari/WebGPU acceptance.
- The two documentation-only braces/http-cache-semantics advisories retain
  local fixes and regression tests; upstream-version audit findings are
  temporarily accepted under the existing expiring documentation allowance.

### Performance

- Cache bounded source/style membership for large solid vector layers; pan selects
  chunk bounds and only retests boundary arcs. Cache dense/null spatial queries and
  preserve compatible in-flight boundary jobs without resetting the geometry Worker.
- Keep conservative bounded stroke ranges for fragmented views and specialize
  compact affine stroke projection without changing source coordinates or MSAA.

- Reduce view geometry preparation overhead: snapshot native arc metadata per partition,
  skip structurally degenerate display fills, preserve exact Earcut indices for convex
  triangles/quads. Preserve the existing timer-based cooperative yielding.
  Keep the existing single Worker, resource budgets, and every source feature.

- Reuse resident fill storage for contained same-detail views and include command
  preparation in progressive-frame pacing, without changing Worker concurrency,
  source detail, layer order or cache budgets.

- Yield GeoPackage scans by elapsed CPU time without nested timer delays; transfer
  the fully validated dataset in acknowledged row batches with packed signed arc
  references. Restore native editable shapes without one monolithic clone task,
  preserve 64-bit integer/Boolean/BLOB fields and cancellation atomicity.

### Fixed

- Require the existing MapLibre peer so a clean core install can resolve public
  TypeScript declarations; basemap activation still requires the integration plugin.
- Disable benchmark controls until initialization finishes so early changes are not lost.
- Defer example toolbar layout writes to animation frames to avoid ResizeObserver loops.
- Correct installation guidance to use browser bundler TypeScript resolution;
  the published declarations require bundler resolution for their extensionless relative imports.
- Retain luma.gl 10.0.0-alpha.1 and its WebGL context-recovery fixes; pin
  shadertools to the same release so downstream installs avoid alpha.2's broken metadata.
- Keep bundled mapshaper and GeoPackage as build dependencies, avoiding redundant
  downstream installs of their vulnerable Node dependency trees.
- Backport fflate's bounded ZIP64 header parser into mapshaper's embedded copy,
  preventing malformed ZIP/KMZ imports from hanging the browser.
- Run macOS Firefox browser tests with a window so WebGPU can obtain an adapter.
- Pin Playwright 1.64's 2026-10-02 preview to test Firefox 156's fix for
  content-process crashes when a compiling Worker is terminated.
- Retry the 2.5D readiness assertion while asynchronous rendering settles.

- Preserve self-intersecting polygon fills on WebGL2/WebGPU using even-odd
  display tessellation without changing editable source topology.
- Fall back to browser-rendered text when default MSDF fonts lack glyphs, retain
  mixed text paint order, and isolate font loading failures between label owners.
- Match point rendering across backends for translucent overlaps, zero radius,
  and hollow point outlines; retain bitmap atlas contents while older frames use them.
- Serve example URLs ending in `index.html` from the development server.
- Update vulnerable documentation dependencies within their supported version ranges.

- Reuse full interior fill chunks across camera storage windows to avoid duplicate
  geometry exhausting the working set during GeoPackage pan handoffs. Report queued,
  building, failed and budget-blocked entries independently; a failed chunk no longer
  starves independent later work. Existing geometry and index budgets remain unchanged.

- Present polygon fills and their optional outlines as one composite command on
  WebGL2/WebGPU. Couple dependent geometry chunks, retain compatible complete pairs
  during navigation, and keep independent regions progressive without changing
  shared-edge rendering, paint order, or standalone line layers.

- Keep resident vector geometry visible while camera-dependent chunk membership or
  display LOD changes. Commit overlapping replacements atomically, preserve paint
  bucket identity and ordered icons, and protect handoff resources within the
  existing cache budgets. Filtering and source edits still invalidate old content.

- Reject geometry results when cancellation or disposal occurs after a Worker reply
  but before the awaiting caller receives it, including single and batched jobs.

- Retire inactive GPU styles and dash textures after submission, including native bundle lifetimes;
  unify image binding retirement and reuse WebGL image bindings across repeated draws.
- Make luma teardown discard pending frames and finish independent resource cleanup after errors.
  Expose known GPU memory categories without treating geometry counters as total VRAM.
- Remove the unused batch drawing path and engine-only shader metadata; share raster tile upload/commit code.

### Changed

- Share exact Worker-owned non-indexed geometry backing allocations across split meshes and
  clip split fill storage as it is produced, avoiding retained full/clipped mesh arrays.
- Warm only production luma pipelines; compile the three diagnostic reference variants on demand.
- Upload canonical binary-alpha raster display pixels without a Canvas intermediary. Keep exact
  owned snapshots, producer-side alpha classification, continuous-alpha compatibility and bounded
  Canvas pressure fallbacks; expose representation and direct-upload diagnostics.

- Reuse glyph/bitmap label buffer capacity, VAOs and bounded CPU staging across navigation;
  retain current collision, ordering and atlas-generation checks.
- Yield within multi-mesh geometry uploads, reserve their full working set before yielding,
  roll back cancelled/failed partial uploads and expose upload-slice diagnostics.

- Retain conservative resident stroke envelopes and group uniform fill pages; compile
  adjacent partial draw ranges without crossing invisible or retired geometry.
  Validate ranges against their original slices, retain owned WebGL range VAOs,
  and disable similarity-only stroke clipping under nonuniform navigation.

- Coalesce small formal GPU geometry jobs into bounded eight-job/2 MiB Worker messages,
  retaining independent chunk/version identities, first feedback, cancellation and per-item errors.
  Avoid a second coordinate scan for bounded unsimplified native arcs while keeping exact
  counting for larger/retained/custom inputs. Keep one geometry Worker, source precision,
  MSAA, GPU budgets and import behavior unchanged; report batching admission separately.

- Pack uniform opaque strokes into lossless XY / high-low cohorts, omitting only exactly
  zero low components; retain precise endpoints, source geometry, MSAA and the existing byte cap.
  Group only order-independent opaque MSAA stroke scopes by physical buffers and selected ranges.
  Retire cached draw plans by exact mesh dependencies instead of clearing unrelated scope bundles.

- Cache exact ordered GPU draw plans and scope-local mesh styles; replay compatible
  WebGPU mesh commands through a native MSAA4 bundle bridge without changing luma dependencies.
  Preserve logical draw statistics, range/style/resource invalidation and mixed-pass ordering.
  Split/coalesce retired geometry-page intervals without relocating live data and skip repeated
  ownership maintenance only for unchanged complete resident frames under unchanged memory pressure.

- Reduce opaque affine MSAA stroke work with valid-segment instances and Worker-precomputed
  width-independent joins; retain long/raw, translucent, dashed, arrow and perspective paths.
  Upload compact strokes and uint16 fills directly into bounded shared GPU pages, batch only
  consecutive compatible resident slices, reuse freed slots and include page slack in existing
  geometry limits. Preserve source geometry and 4x MSAA; floating-point join evaluation may
  cause sparse edge-sample differences. Add separate CPU/GPU benchmark measurements.

- Reduce formal GPU geometry overhead with numeric feature-cache keys and an intrusive LRU,
  stable Morton radix ordering, lossless uint16 fill chunks with aligned uploads, and bounded
  consecutive path batches after fine spatial selection. Retain completed LOD partition plans
  within a bounded metadata cache and yield coordinate packing only at actual time slices.
  Keep source precision, painter order, cancellation and the existing GPU memory limits.

- Prepare formal GPU polygons and paths directly from flat coordinate/offset buffers;
  batch cheap simple rings without per-feature meshes, use typed index remapping and
  tight child bounds, and separate bounded CPU batches from small GPU allocations.
  Reuse source-anchored, conservatively quantized stroke detail frames across pans;
  the half-device-pixel approximation bound is retained, but snapping phase can differ.
  Keep raw paths available with screenPathFiltering disabled. Use monotone job cursors,
  cached ownership/eviction sets and cost-aware progressive presentation. Reuse unchanged
  DisplayArcs on metadata-only source registration without weakening edit invalidation.

- Present ready formal GPU geometry progressively in parent/paint order rather than waiting for
  an entire viewport. Replay resident geometry at the current camera during navigation, coalesce
  viewport replenishment, and preserve CSS label/icon dimensions. Add conservative indexed-triangle
  culling within huge polygons and a bounded exact per-feature Worker tessellation cache.
  Protect current replay buffers and shared allocation limits, cancel stale work, and guard MSDF
  atlas generations against recycled UVs. Canvas2D retains its existing navigation policy.

- Prepare large formal GPU geometry as stable, bounded chunks in a lazy dedicated Worker;
  preserve overlapping chunk buffers, original attributes, source data and icon overlap order.
  Add `geometryWorkerUrl` and optional `screenPathFiltering` (default true for opaque solid
  large strokes). Submit complete ordered frames, cancel obsolete preparation, bound GPU
  allocations, and report over-budget geometry instead of silently omitting source features.

- Add shared Canvas2D / WebGL2 / WebGPU renderer buttons to every example header.
  Pass the selected backend explicitly on every formal map creation, preserve other URL
  settings on reload, keep recovery controls available before GPU initialization, and
  reconcile legacy experimental selectors with the GPU backend choices available in those demos.

- Default formal `Emap.create()` maps to the luma WebGL2 main painter; accept explicit
  `renderer: 'canvas2d' | 'webgl2' | 'webgpu'` and expose `getRenderer()`. Keep the existing
  Canvas2D editing overlay, source/style/filter/history services, and explicit Canvas fallback.
  Await native provider/device readiness, clean failed/cancelled initialization and GPU resources,
  reuse geometry and immutable raster textures, and deploy lazy sibling MSDF worker assets.
  Formal raster colorization and View remain unchanged; specialized integer-raster and 2.5D
  capabilities retain their separate experimental scope.

### Fixed

- Protect all preceding-frame geometry requests while the next frame is collecting
  draw slots, and verify resident entries before declaring asynchronous geometry complete.
  Recover missing entries instead of silently dropping chunks or stalling navigation.
- Bound cold polygon GPU uploads to conservative viewport coverage with a small stable
  guard band, retaining complete triangles, holes and original source records. Reuse
  resident full-coverage meshes when possible and retain the shared geometry budget.

- Reuse valid formal WebGL2/WebGPU frames during pan/zoom regardless of CPU submission
  time, while retaining Canvas2D's adaptive navigation and full redraws for content changes.
  Cache viewport-filtered arc and candidate-outline preparation before geometry lookup;
  preserve signed/directional strokes, mutable selectors, edit revisions, source disposal,
  and the existing bounded geometry budget without changing point density or display precision.

- Keep GPU main geometry synchronized with live vertex previews without invalidating unrelated
  sources; finish a drag safely when history listeners clear hover state after truncating redo.
  Snap raster patches and scissor to actual rounded backing dimensions at fractional DPR,
  avoiding transparent seams while retaining half-opacity progressive coverage on all three backends.
- Regenerate capability schemas to include the attached symbol API and its labeling/icon settings.

- Restore benchmark-equivalent vector optimizations in the luma 2.5D example: perspective-aware Worker screen paths, original-point LOD and ground-plane snapshot navigation. Prepare visible display dependencies first without changing the comparison harness's eager A/B mode, and release replaced or cancelled vector sources.

### Added

- Add an attached `symbol.layout` / `symbol.paint` settings mapper for existing point,
  line and polygon layers, with QGIS-inspired `symbol.labeling` controls, explicit named
  image reference sizes, em/factor/anchor conversions, atomic property setters and
  synchronized legacy label/icon APIs. Add `removeLayerSymbol()` as the explicit alias
  of `setLayerSymbol(id, null)`. Keep luma/MSDF/HarfBuzz/LOD/rendering unchanged and
  document the supported MapLibre-inspired subset and its available properties.

- Add image icon symbols to existing point layers via `CircleLayerSpecification.icon`
  and `Emap.setLayerIcon`, attached to their existing layer-tree entries. Reuse point/LOD GPU buffers
  in WebGL2/WebGPU with shared sprite textures, anchor/rotation/offset, tint and opacity;
  retain Canvas/filter compatibility, bounded cancellable loading, nonfatal fallback,
  label spacing, source ownership and resource cleanup. Add controls to existing luma pages.

- Replace the luma label bitmap path with real glyph-level RGB MSDF generated from
  font outlines in a lazy, owned Worker. Shape with HarfBuzz/bidi, share glyphs
  across labels, sizes, colors and DPR, and render halo/fill in GLSL and WGSL.
  Ship local OFL Noto subsets and explicit fontUrl loading, keep parent-layer
  ownership/collision rules, bounded caches, cancellation and nonfatal font errors.

- Add owner-bound `LayerSpecification.label` and `Emap.setLayerLabel` for point, line
  and polygon annotations, with safe field/expression text, font/halo settings,
  interior/parallel placement and cross-layer collision avoidance. Render bounded
  MSDF glyph atlases as instanced luma WebGL2/WebGPU quads; inherit parent visibility,
  filtering and data revisions through the parent layer-tree entry. Add controls
  to the existing benchmark, 2.5D and editor pages and an optional Canvas text pass.
  Keep labels disabled by default and document placement/performance limits.

- Add an opt-in luma 2.5D ground-plane camera and `luma-25d` example, with shared
  WebGL2/WebGPU projection for vectors, RGBA images and native integer GeoTIFFs.
  Support pitch/bearing, ground picking, pointer-anchored navigation, four-corner
  culling, perspective-aware raster detail and per-region coverage uniforms.
  Keep the formal map's two-dimensional interaction model; document
  the lack of terrain, extrusion, automatic reprojection and production editor integration.

- Read nonoverlapping original raster cores and reuse resident integer GPU textures
  for exact halo edge/corner copies. Add a bounded Worker upload layout for UInt8/
  UInt16 data, reducing duplicate decode, planar intermediates and main-thread packing;
  retain original samples, NoData, sampling resolution, cancellation and coverage ownership.
- Support UInt8 RGB GeoTIFFs in the experimental luma raster page, including planar
  external overviews. Retain legitimate independently rounded integer-reduction
  overview dimensions, including the J50D001006 1/8 level. Add folder selection with relative-path TIFF/OVR pairing and
  real-file regressions for all five cdf20250916042716 images. Default runtimes remain unchanged.

- Add an isolated real-TIFF memory profiler covering main/Worker V8 heaps, ArrayBuffer
  backing storage, macOS process footprint, natural GC traces, navigation frame gaps,
  repeated loads and disposal. Add an optional aggregate GeoTIFF block-cache ceiling;
  the dynamic raster example uses 32 MiB without changing other callers' adaptive defaults.
  Report raw-read Worker cache gauges, reuse bounded UInt16 upload packing storage,
  and throttle example diagnostics independently of rendering. Memory budgets measure
  tracked caches; total browser/driver memory requires separate measurement. Production
  uses natural GC.

- Batch adjacent original raster windows with bounded 2D/strip-aware reads in the
  dynamic luma example. Reuse shared planes for UInt16 texture packing and publish
  disjoint progressive coverage without double alpha or old NoData bleed-through.
  Keep pointer/camera upload pauses independent; add real-TIFF progress regressions
  and same-resolution before/after measurements. Default runtimes remain unchanged.

- Add a live `luma-raster` example with a source-CRS Canvas comparator and
  WebGL2/WebGPU UInt16 data textures. Keep TIFF sources open, fetch native-window
  overviews on navigation, reuse numerical textures on style changes, and perform
  NoData-aware nearest/bilinear sampling, stretching and band mapping in shaders.
  Bound requests/uploads and cache memory; retain complete previous views during
  source-level transitions. Keep cross-CRS reprojection in the formal Canvas path.
- Add exact, bounded column-window reads for eligible uncompressed pixel-interleaved
  integer strips. Bypass metadata-page read-ahead only for validated pixel ranges;
  preserve compressed, predicted, planar, non-native-endian and tiled read paths.
  Include raw-read diagnostics, original-file pixel checks and dynamic raster benchmarks.

- Reuse Canvas micro-arc and half-device-pixel consecutive-command filtering in the
  independent luma backgrounds, with separate switches and explicit display-approximation
  metrics. Keep polygon fills/holes and original editing geometry unchanged. Build in the
  data Worker with exact view/DPR/revision keys, atomic replacement and stale-result guards.
  Preserve collapsed Canvas strokes and fall back to original chunks on coordinate overflow
  or screen-cache budget pressure. Separate filtered warm draws from raw ABBA and fast-nav.

- Add Canvas-style snapshot navigation to both experimental luma examples. Reuse a
  completed frame during gestures and defer full-detail redraw until settling;
  keep raw A/B measurements snapshot-free. Publish snapshots after asynchronous GPU
  completion, rebase interrupted gestures, and invalidate stale captures on changes.
- Conservatively cull immutable path instance ranges outside the expanded viewport.
  WebGL reuses bounded offset-VAO caches; WebGPU uses firstInstance. Preserve original
  vertices, short paths, joins, dash distances and compositing order. Add separate
  preview/full-redraw and candidate/submitted-segment counters plus real-file tests.

- Add full-precision MSAA path rendering in the independent luma examples,
  adapting GeoArrow/deck.gl PathLayer's six-vertex indexed segment/join envelope.
  Keep all original path coordinates and segments, round joins/caps and pixel widths
  at full line/polygon detail. Same-color opaque strokes reuse private coverage depth
  without blending; color changes and intervening layers preserve drawing order.
- Expose optimized, same-MSAA reference and legacy analytic path modes. Retain the
  existing analytic path for translucent/dashed strokes and missing multisampling.
  Add a real-file line runner and optional local GeoArrowPathLayer comparison.
  Antialiasing differs from the old analytic shader; only the same-MSAA reference
  is used for exact coverage-equivalence assertions.

- Reuse the existing world-anchored `PointLod` in both luma examples, enabled by
  default with a 3 CSS-pixel cell target. Build original representative IDs in
  the data Worker and cache their GPU buffers across pan/DPR changes. Add an
  off switch and a separate grid-size control; preserve full lines/polygons and
  authoritative selection/edit/export coordinates. Superseded grid requests
  are coalesced and stale edit/configuration results cannot repopulate caches.
- Record point-aggregation state in benchmark schema v4. Full-precision runners
  explicitly disable aggregation; add a separate real-file point-LOD runner.

- Add a four-vertex, analytic-antialiasing circle specialization based on
  GeoArrow/deck.gl ScatterplotLayer. Keep native mapshaper coordinates and every
  point instance. Add an optional read-only local GeoArrow comparison runner.
- Optimize consecutive same-color opaque circle runs with separate core and
  fringe passes across spatial chunks. Preserve exact fractional coverage,
  color/layer ordering, and the standard path for transparency and other symbols.
  Both WebGL2 and WebGPU support an explicit same-shader reference switch.
- Add point strategy, CSS radius and opacity controls, original-coordinate pixel
  comparisons across DPRs, and complete real-point benchmark reports.

- Add `luma-vertex-editing`, an independent real-file example for original-geometry
  selection, native vertex/point dragging, cancellable previews, undo/redo and
  selected-feature export. Full-detail backgrounds, original selection outlines and edit
  handles all draw through luma WebGL2. Use existing feature-query, selection,
  history and topology-aware vertex commands; preserve shared nodes and rings.
- Synchronize coordinate edits into the render Worker in revision order and
  regenerate only affected spatial chunks. Unchanged full-detail buffers stay resident.
  Selected-feature GeoJSON exports retain source coordinates and CRS (GeoJSON 2008).

- Add direct mapshaper-to-GPU geometry packing with pinned luma.gl v10 alpha
  dependencies; the formal renderer integration and compatibility scope are
  described above.

- Add an independent `luma-benchmark` example with actual Canvas2D/WebGL2 output,
  local mapshaper point/line/holed-polygon datasets, streamed vector imports and
  fixed decoded GeoTIFF tiles. Sequential ABBA navigation reports real rAF cadence,
  CPU draw/submit timing, preparation costs, tracked resources and JSON results.
- Add `examples:luma` and `test:luma` commands. Retain explicit Canvas2D presets.

### Fixed

- Fix the experimental WebGPU raster scissor origin so TIFF tiles are not clipped
  against vertically mirrored rectangles. Preserve WebGL behavior; add DPR unit
  regressions, real-TIFF Canvas/GPU coverage checks and a source-cold/fixed-texture
  raster baseline runner. Keep the formal raster decoding and coloring pipeline.

- Fix deep-zoom GPU/editor coordinate drift with independently scaled high/low
  position differences in GLSL and WGSL. Keep uniform layouts aligned and anchor
  each stroked endpoint directly. Add real-LUCC pixel projection, cached/uncached
  editing, screen-filter, DPR and original-coordinate pointer-hit regressions.

- Keep luma editor vertex handles live while complex polygon fills synchronize in
  the Worker. Cache only the completed background, never the selection overlay;
  use explicit unpremultiplied bitmap capture to avoid darkening translucent fills.
- Publish edited fill/stroke caches atomically and refresh only affected same-view
  screen-path chunks. Reuse validated original triangulations with a bounded Worker
  cache; retriangulate when local validity or ring membership changes.
- Suppress partial luma editor frames during loading and context restoration,
  including resize-triggered redraws. Preserve the prior complete scene until
  edited replacement buffers are ready instead of clearing live chunks early.

- Fix near-to-far stalls in the luma examples: render screen-filtered strokes
  independently of evicted raw path buffers, prioritize current-view screen work,
  and retain full polygon triangulations before unused raw lines within the same
  256 MiB cache budget. Preserve source geometry, filtering rules and drawing order.
  Track the latest snapshot view so gesture end cannot enqueue a previous near view.
  Add real-wheel zoom-out regression and a separate transition-latency runner.

- Compute path directions from high/low source-coordinate differences before
  applying the viewport transform. Avoid repeated absolute-position projection
  and skip padding instances before join work, without dropping short segments.

- Allocate path template buffers only during GPU initialization, never while flushing
  point batches; release cached path vertex arrays with their owning meshes.

- Align render-Worker coordinate patch results with the full-geometry source
  contract. Vertex edit/undo/redo cache invalidation now consumes updated chunk
  objects instead of accidentally treating numeric chunk IDs as objects.

- Resolve luma v10's deferred drawing-buffer resize before setting the viewport;
  align fractional-DPR backing dimensions in the A/B harness and pass complete
  external-image upload dimensions. Retain immutable offscreen textures within a
  bounded cache, skip redundant sampler state changes, and explicitly release
  them when benchmark data changes. Release vertex buffers if index allocation fails.

### Changed

- Make the standalone luma benchmark start empty and use explicitly selected real
  files. Replace generated performance scenes with a repeatable five-file local runner
  that records full-extent, far, close-up, actual dragging, raw frame samples,
  input SHA-256 identities, pixels, memory observations and disposal results.
- Stream large GeoJSON FeatureCollections in a dedicated Worker through mapshaper's
  native parser and topology builder. Keep attributes/CRS and transfer raw arc
  buffers instead of allocating one giant decoded GeoJSON string. The normal
  import byte limit still applies; benchmark-only feature/vertex caps are removed.
- Replace the experimental display LOD with a single full-detail geometry cache:
  retain every original point and boundary at full detail, including small features.
  Keep conservative spatial culling, source revisions, Worker preparation and
  local edit invalidation. Add native WebGPU/WGSL alongside WebGL2 using pinned
  luma v10. The authoritative dataset is unchanged.

## [0.13.1] - 2026-09-19

Changes since [v0.13.0](https://github.com/mapseekai/emap/compare/v0.13.0...v0.13.1).

### Changed

- Write GeoTIFF row chunks directly into each display tile's final RGBA buffer,
  removing temporary full-tile arrays and full-buffer merge scans while preserving
  nearest/bilinear, NoData, palette and alpha behavior.
- Use pinned `@developmentseed/lzw-tiff-decoder@0.2.2` for bounded LZW blocks.
  Initialize its embedded WASM lazily inside the existing classic Worker; keep
  the bounded JavaScript decoder when WASM is unavailable or blocks exceed the
  small-block envelope. Validate LZW codes and decoded size before WASM calls.
- Add a top-first source render order shared by vector sources and source-scoped
  render passes. Raster layers now register individual source passes so raster
  and vector sources can be interleaved on the same map canvas without changing
  edit/highlight overlay behavior.

### Fixed

- Respect mixed raster/vector Z-order instead of forcing every raster below every
  vector. Preserve NoData transparency, alpha compositing and point-LOD cache
  retention when a frame is rendered in source blocks.

## [0.13.0] - 2026-09-18

Changes since [v0.12.0](https://github.com/mapseekai/emap/compare/v0.12.0...v0.13.0).

### Added

- Add GeoTIFF Performance Diagnostics with cumulative file-I/O, compressed-page
  and decoded-block cache, block-load, assembly, colorization, Worker/transfer,
  planning and Canvas-upload counters. The example can record one operation,
  freeze on settle, report environment/LOD, and copy JSON for Windows/macOS comparison.
  Add final-view tile-grid/planning-generation diagnostics plus decoded-block eviction,
  churn, occupancy, capacity, entry and oversize-skip counters to distinguish tile
  amplification from cache thrashing.

- Add a bounded GeoTIFF tile-pipeline Worker pool for genuine parallel decoding
  and off-main-thread resampling/stretch/RGBA generation. Keep raw pixel queries,
  share source statistics, divide caches, reserve aggregate in-flight memory,
  and retain physical slots until cancelled work acknowledges completion.
- Add optional source `renderTile`/processing diagnostics, serialized Float64 warp
  meshes, Worker version validation and multi-worker lifecycle/correctness tests.

- Let the GeoTIFF example authorize a local directory and automatically associate
  `a.tif` with sibling `a.tif.ovr`, while retaining manual file selection for
  browsers without directory-handle support.
- Allow GeoTIFF callers and the example to override file NoData with a numeric value or explicitly disable NoData with `null`.

### Changed

- Improve GeoTIFF throughput with tiled block-footprint Worker affinity, decoded-block working-set sizing, striped row scheduling/cache locality, faster LZW/DEFLATE decode paths, direct chunky RGB8 rendering, and bounded block-decode memory. Near LOD boundaries, tiled overviews may be selected with up to 1.4× upsampling to avoid base-level I/O spikes.
- Extend GeoTIFF diagnostics with exact selected-level processing, dispatch/task errors, cache working-set/eviction metrics, and native Deflate status while keeping diagnostic block-identity tracking bounded.
- Expand examples so the GeoTIFF viewer can load multiple raster files and the mixed-data viewer can display multiple vector formats together with multiple local GeoTIFF layers.

### Fixed

- Reduce raster fragmentation with a configurable 60ms ready-tile presentation
  window; flush completed batches immediately without waiting for slow siblings.
- Reuse bounded compressed file pages and decoded TIFF blocks; accelerate numeric
  row assembly and nearest display while preserving fallback codecs and values.
  Release all additional caches/timers on cancellation or disposal; add opt-in
  same-local-file throughput benchmarks and cache/correctness regressions.

- Recognize three-band MINISBLACK/RGB overview tag differences without changing
  raw sample values or memory budgets. Keep alpha and incompatible colorspaces
  guarded, reject unusable explicitly selected `.ovr` files before pixel reads,
  and clarify that external overviews must be explicitly selected in the example.

- Remove Vite browser-build warnings from the local examples: guard the upstream
  GeoPackage SQL.js Node-only fallbacks without broad polyfills, remove stale root
  `/style.css` links, and mark the packaged GeoTIFF sibling Worker URL as runtime-resolved.

- Release removed GeoTIFF metadata with weak plugin ownership; clear decoder
  directory/file references on disposal and keep serial read sentinels free of
  decoded pixel results.
- Complete raster teardown even when a custom source throws, settle cancelled
  waiters without retaining consumers of uncooperative read promises, and clean
  pending Worker callbacks/listeners/timers. Clear removed example File references.
- Explicitly release map and overlay canvas backing pixels and drop example
  debugging Fiber/file handles on map disposal.
- Add Chromium forced-GC regressions for repeated load/navigation/removal,
  plugin restarts, map disposal, and externally retained cancelled reads.

- Default multiband rasters to RGB while allowing an explicit single-band gray
  view with channel selection. Preserve alpha, use the selected band's statistics,
  and clear obsolete channel ranges when switching bands. Add example controls
  and regressions for RGB/gray switching and automatic single-band selection.
- Auto-stretch non-UInt8 raster values using bounded source-wide statistics,
  preserving original samples and excluding nodata/non-finite/transparent values.
  Add Float16 decoding, explicit stretch modes and numerical raster examples.
- Hold raster viewport I/O during wheel/drag/camera navigation; after idle,
  progressively present ready tiles with disjoint old-resolution fallback clips.
  Preserve partial presentations across interruptions; never double-blend alpha
  or show stale raster data through ready NoData regions. Failed tiles no longer
  cancel sibling reads. Compact fallback fragments under the existing cache budget.
  Opacity changes reuse pixels; expose progressive `presentedTiles` diagnostics.

- Add optional `/geotiff` with local-file range reading, a self-contained decoder
  Worker, read-only raster services, bounded tile caching and Canvas render passes.
- Require valid pyramids before decoding original files strictly above 2GiB;
  validate internal IFD/SubIFD and explicitly associated `.ovr` overviews.
- Add RGB/grayscale/palette display, numeric bands, NoData/unassociated alpha,
  fixed ranges, nearest/bilinear resampling, display reprojection and pixel queries.
- Add JSON-safe external references and handle-based reopening without storing
  source bytes; host/Loom persistence remains a separate integration.
- Add bilingual raster guides, a local-file example and browser regression tests.

### Compatibility

- Raster layers currently form a stack below vector layers. Rotated/sheared grids,
  independent validity masks, associated alpha and unsupported sample/color
  formats are rejected explicitly. Benchmark coverage at this release remains below
  real multi-gigabyte throughput workloads.
- Custom painter/render providers must implement the new `drawRasterImage` and
  `registerPass` rendering contracts to host raster plugins.

## [0.12.0] - 2026-09-15

Changes since [v0.11.2](https://github.com/mapseekai/emap/compare/v0.11.2...v0.12.0).

### Breaking changes

- Move map capabilities, providers, interactions and controls to native
  `cordis@4.0.0-rc.10` plugins. Initialize with `await Emap.create(options)`
  or await `map.ready`; await control mounting/removal and `map.dispose()`.
- Configure and extend maps through `map.ctx`, `ctx.plugin`, injected services
  and presets. Controls follow their service dependencies through suspension,
  reactivation and disposal.
- Move MapLibre integration to the optional `/maplibre` entry and
  `mapLibrePlugin`; MapLibre GL is now an optional peer dependency.
- ZIP imports accept only Shapefile data and its SHX/DBF/PRJ/CPG sidecars.
  Each SHP remains an independent layer in one dataset. The first non-empty
  matching PRJ in SHP import order supplies the archive CRS; later PRJs are
  ignored and coordinates are not reprojected. ZIPs without SHP data are rejected.

### Added

- Add `/context`, `/services`, `/providers`, `/plugins`, `/presets` and
  `/ai` package entries for runtime composition and capability discovery.
- Add `/geopackage` vector import with direct GP Binary/WKB decoding through
  SQLite WASM. Feature tables retain independent layers in one dataset with
  shared topology; tile/raster tables are excluded.
- Add `geoPackagePlugin`, main-thread and Worker APIs, cancellation, progress,
  resource budgets and transferable coordinates. Preserve NULL/empty features
  and large integer attributes, normalize mixed CRSs, retain XY from Z/M input,
  and reject unsupported curves.
- Ship GeoPackage worker/WASM assets and a multi-layer example with browser
  tests for Worker/main-thread parity.
- Add bilingual quick-start guides and an `llms.txt` documentation index.

### Fixed

- Normalize WKT coordinate-system metadata, including GeoPackage CRS handling.
- Reduce vertex-overlay rendering work by visiting shared arcs once and batching
  vertex dots; bound arrow-dot caches by bytes and reuse computed styles per frame.
- Preserve Arrow fields such as `__proto__` as ordinary data properties.
- Exclude Symbol-keyed properties from generated capability JSON schemas.
- Fix Apache Arrow bundling and align documentation with current selection,
  event, source-layer, Worker and package-entry APIs.

### Changed

- Reorganize internal source into `domain`, `engine`, `runtime`,
  `integrations`, `ui` and `shared`; colocate unit tests and separate
  integration, browser, build and public-type checks.
- Expand release verification with runtime, lint, architecture, capability,
  test-layout and public-type checks.

### Security

- Enforce raw-input byte budgets for URL, in-memory and plugin imports,
  including streamed downloads.
- Limit GeoPackage integration to the SQL.js adapter and update its transitive
  image-size dependency to 2.0.4; native better-sqlite3 builds remain disabled.


## [0.11.2] - 2026-09-14

### Changed

- Upgrade DuckDB-Wasm to `1.33.1-dev64.0` and align the Apache Arrow development
  and peer dependencies with DuckDB-Wasm's `^17.0.0` requirement so both use a
  single Arrow version.

## [0.11.1] - 2026-09-12

### Fixed

- Preserve null attribute rows when undoing feature deletion.
- Reject duplicate basenames across combined ZIP and file imports.
- Clear split sketches when their selected source is replaced or reprojected.
- Reject unsupported GeoParquet and GeoArrow geometry encodings instead of dropping geometry.
- Preserve polygon part winding and selection state across dataset-operation history replay.

## [0.11.0] - 2026-09-11

### Added

- Create empty layers with `map.createLayer()`, including a name, geometry type,
  coordinate reference system, typed fields and default values. Includes an
  interactive create-layer example.
- Automatic density LOD for large circle layers, with stable original Point/MultiPoint
  representatives, bounded scale caches and indexed warm pan queries. Configure
  `pointLod: { cellSize: 8 }` or disable with `pointLod: false`.
- Pointer picking follows painted representatives (including CSS snapshot navigation)
  and selected/highlighted overlays. Range queries, edits, attributes, exports and
  source-only snapshots retain original data. Includes a seeded dense-point example
  with click and Shift-box selection for validating LOD selection semantics, plus
  separate cold-build/warm-query benchmarks.

### Fixed

- TopoJSON export now preserves coordinate precision by default, preventing
  coordinate shifts during repeated save/import and GeoJSON/Shapefile export
  workflows. Set `quantization: true` to opt into the previous lossy automatic
  quantization. Previously quantized data must be reimported from the original
  source to recover its precision.

## [0.10.1] - 2026-09-09

### Maintenance

- Republished the current `v0.10.0` release line after the release verification
  gate passed across builds, tests, browsers, documentation, and package audits.

## [0.10.0] - 2026-09-09

### Added

- Layer display filters: `addLayer({ filter })`, `map.setFilter(id, expression)`,
  and `map.getFilter(id)` apply a MapLibre-subset boolean expression per render
  layer so only matching features render, hit-test, and highlight. Data is
  untouched, filters never enter undo history, and `setFilter` fires
  `layerchange` with reason `'filter'`. Attribute tables can bind the filtered
  view via `map.features.iterFiltered(renderLayerId)` /
  `map.features.countFiltered(renderLayerId)`; the unfiltered `iter()`/`count()`
  keep their full-data semantics. A non-boolean evaluation result deactivates
  the filter and fires a structured `error` event carrying `layerId`,
  `filterExpression`, and `valueType`.


## [0.9.2] - 2026-09-09

### Fixed

- The public entry now re-exports `setDatasetCrsMetadata`, which was declared in
  `dist/geo/crs-resolver.d.ts` but unreachable from `@mapseekai/emap`. Consumers
  no longer need to mirror the helper to set explicit CRS metadata on detached
  datasets before map attach. The coordinates/CRS guide documents the function
  in both languages.

### Security

- Upgraded `maplibre-gl` to `^6.4.1` to patch a critical XSS sanitizer bypass in
  `DOM.sanitize()` (advisory 1193680). New high-severity `js-yaml` and `svgo`
  advisories reachable only through the Docusaurus documentation toolchain were
  reviewed and added to the dated audit allowlist.

## [0.9.1] - 2026-09-08

### Added

- Added a getting-started KML viewer example with a bundled fixture.

### Changed

- Refreshed the README and bilingual documentation around the current API and
  consolidated colocated tests, including DuckDB integration-test discovery.

### Fixed

- Direct KML input is decoded correctly, and the browser bundle now registers
  `@tmcw/togeojson` for KML conversion.

- Measurement and drawing previews now use a separate Canvas overlay with
  animation-frame coalescing, avoiding full layer redraws on every pointer move
  and preserving fast navigation while measuring, drawing, reshaping, or
  auto-completing polygons.
- New-feature snapping rejects distant arcs by their bounding boxes before
  inspecting vertices and segments, reducing cursor latency on large datasets.
- Auto-complete polygon submission now plans against a local mini-dataset and
  commits an undoable in-place geometry patch instead of cloning and rebuilding
  the entire dataset. Shared boundaries, attributes, selection, and undo/redo
  are preserved; ambiguous or distant boundary closures fall back to complete
  geometry planning to avoid missing faces.

## [0.9.0] - 2026-09-07

### Added

- Added `release:verify` as the single complete gate for CI, local npm publication,
  and release-tag publication, including the real-browser and Canvas pixel checks.
  Generated API page and anchor links are now validated in both documentation languages.
- Added regression coverage for null geometries, nearest-neighbor field collisions,
  deterministic ordering, stale writeback, literal tool IDs, and required output destinations.
- Added DuckDB example pages for every remaining `duckDbToolbox` processing tool:
  densify, multipart-to-singlepart, extract-vertices, point-to-line,
  line-to-polygon, polygon-to-line, near, nearest, spatial-filter, spatial-join,
  attribute-join, dissolve, collect, merge, append, and reproject, plus a
  `duckdb-toolbox` page demonstrating `duckDbToolbox.search()`/`execute()`. The
  DuckDB overlay example now also offers clip, union, and symmetric-difference,
  and a shared coverage test maps all 43 toolbox tools to example
  actions/pages.
- Added a unified browser-side DuckDB Processing Toolbox covering Overlay, Proximity, Aggregate, Join, Geometry, Transform, Selection, Data Management, and Attribute tools. `duckDbToolbox` is the canonical Agent/UI/workflow registry, and all tools reuse the shared Arrow, DuckDB-Wasm, and dataset pipeline.
- Added the canonical short processing APIs, including `spatialRelation`, `spatialJoin`, and `spatialSummaryJoin`, with Agent-oriented metadata, semantic aliases, parameter schemas, and a unified `duckDbToolbox.execute()` entry point.
- Added `map.ops.fillRing()` and the `fill` mode of `map.ringEdit` to turn an
  existing polygon hole into a new feature that reuses the hole's boundary
  arcs. The advanced edit toolbar now exposes a **Fill Hole** action, and the
  public `FeatureAppendCommand` / `FeatureAppendCommandOptions` API supports the
  underlying undoable append workflow.
- Added attribute-driven fill styling. `map.ops.classifyFeatures()` can classify
  records with quantile, equal-interval, nice, or categorical methods and bake
  mapshaper-compatible `fill`, `stroke`, `stroke-width`, or `r` fields. The
  operation is undoable, returns a stable `ClassificationResult`, supports an
  explicit null color, and publishes defensive copies of caller-owned arrays.
  Rendering baked fields is opt-in through `styleSource: 'mapshaper'`; class
  counts above the normal 256-bucket budget still render and emit a `warning`.
- Added a validated `fill-color` expression subset for `get`, `match`, `step`,
  linear `interpolate`, comparisons, and boolean composition. Expression results
  are cached by expression, dataset identity, layer, and `attributeVersion`, then
  rendered through Canvas fill buckets to avoid per-feature state changes.
  `StyleExpression` and `bumpAttributeVersion()` are now public APIs.
- Added real-browser smoke coverage for the generated example catalog, GeoJSON
  loading, Canvas painting, pointer interaction, and wheel navigation in Chrome,
  Firefox, and WebKit.
- Added spatial-index render candidates. Layers with at least 10,000 shapes
  prebuild a Flatbush index during source loading, shared with feature queries;
  point, line, and fill rendering visit only the indexed viewport candidates
  when the view covers less than a quarter of the layer extent, and keep the
  direct scan otherwise. Classified line buckets also cache each style
  bucket's ordered arc list, keyed by geometry revision.

### Changed

- Pan and zoom now reuse the existing canvas bitmap once a full draw exceeds a
  30fps budget (about 33 ms, previously 100 ms), and redraw at full quality
  after the interaction ends. A full frame rendered partway through a gesture
  rebases the fast-navigation transform instead of compounding stale deltas.
- **Breaking.** The DuckDB tool metadata types drop the `Spec` suffix:
  `DuckDbToolInputSpec` becomes `DuckDbToolInput`, `DuckDbToolParameterSpec` becomes
  `DuckDbToolParameter`, `DuckDbToolObjectPropertySpec` becomes `DuckDbToolObjectProperty`,
  and `DuckDbToolOutputSpec` becomes `DuckDbToolOutput`.

- **Breaking.** All four DuckDB map-adapter options now require `output.sourceId`.
  `DuckDbMapOpContext.setSourceDataset` must commit synchronously and return `undefined`;
  reuse a stable context/source collection so source versions and request generations can
  be validated atomically before writeback. Stale results return `stale-operation`.
- `DuckDbToolId` now preserves the literal union of actual tool IDs instead of widening
  to `string`. `near` and `nearest` reject unknown CRS by default; `nearest` also rejects
  geographic CRS and conflicting output column names.
- Unreleased documentation uses the explicit `verifiedVersion: unreleased` marker rather
  than claiming validation against a future version. See `docs/release-checklist.md` before tagging.
- Ring and multipart operations (`addRing`, `deleteRing`, `addPart`,
  `deletePart`, and `fillRing`) now commit reversible in-place commands instead
  of replacing an entire dataset. Consecutive edits preserve dataset identity,
  support multi-level undo/redo, and avoid cloning the dataset for every action.
  Deleting rings or parts no longer compacts the live arc collection; MSX export
  compacts an isolated copy so orphan arcs are not serialized.
- `map.ops.reshapeSelected()` and `map.ops.splitSelected()` now use isolated
  mini-dataset planning followed by direct patch commands. Line and polygon
  changes preserve shared-arc ownership, simplified-arc lineage, unselected
  neighbour geometry, and the original live dataset identity. Multi-source
  reshape is prepared atomically and recorded as one composite history entry.
- Dataset state now tracks geometry and attribute changes independently through
  `editVersion` and `attributeVersion`. Attribute commands invalidate style
  caches without forcing geometry-index rebuilds, while stale operation checks
  compare both versions before committing asynchronous results.
- Worker routing now uses record count for `classify` workloads, so large
  attribute operations can offload even when vertex count is near zero. The
  `workerRouting` documentation now demonstrates a real application override
  instead of returning the default decision unchanged.
- Custom `MapshaperAdapter` implementations must now provide the batch arc APIs
  `appendArcs`, `truncateArcs`, and `createArcCollection`. Long ring, part, and
  split writes use batched allocation/truncation while preserving retained
  intervals and simplification thresholds. The old compatibility shims were
  removed after all edit commands migrated to the canonical adapter boundary.
- DuckDB named geometry, attribute, relation, and overlay internals continue to share descriptor-backed dispatch, while `@mapseekai/emap/duckdb` is now organized around the canonical Processing Toolbox API. Examples, README content, and DuckDB documentation use the new tool names consistently.
- `apache-arrow`, `parquet-wasm`, and `@duckdb/duckdb-wasm` are now optional peer
  dependencies rather than mandatory core dependencies. Applications importing
  the Arrow or DuckDB subpaths must install the integrations they use; core-only
  consumers no longer receive these packages through the normal runtime graph.
- The published compatibility baseline is now Node.js `>=22.18 <25`, ES2022,
  Chrome/Edge 109+, Firefox 115+, and Safari 16.4+. TypeScript compilation uses
  bundler module resolution for the package's optional export subpaths.
- `MapshaperOps` now creates one stable operation context per facade instance
  instead of rebuilding the same host proxy object and closures for every call.

### Removed

- Removed the unshipped, unused DuckDB IIFE build; the published DuckDB entry remains ESM-only.
- **Breaking.** Removed all legacy DuckDB executor/registry APIs and `xxxDatasetWithDuckDb` helper names from `@mapseekai/emap/duckdb`. Migrate directly to the final short APIs such as `attributeFilter`, `intersect`, `clip`, `repairGeometry`, `spatialJoin`, `spatialSummaryJoin`, and `spatialRelation`. Toolbox discovery/execution is now exposed only through `duckDbToolbox.*`; the duplicate `DUCKDB_TOOLBOX`, `listDuckDbTools`, `getDuckDbTool`, `requireDuckDbTool`, `searchDuckDbTools`, and `executeDuckDbTool` exports were removed. Unused map adapters `duckDbBufferLayer`, `duckDbGeometryLayer`, `duckDbRelationLayer`, and `duckDbAttributeLayer` were also removed; the actively used source/map adapters remain `duckDbAttributeFilterLayer`, `duckDbGeoParquetQueryLayer`, `duckDbOverlayLayer`, and `duckDbSpatialSummaryJoinLayer`. The old registry/executor implementation paths are no longer part of the runtime architecture.
- Removed the obsolete public exports `quoteCliArg`, `isValidLayerName`,
  `HighlightFeatureRef`, and `LassoStyle`. Internal compatibility aliases,
  string-command runner paths, duplicated control contracts, and superseded arc
  helpers were also removed.
- Removed generated TypeDoc HTML/JSON from version control. API reference output
  is rebuilt by `api:build`, `docs:build`, and release verification instead of
  being maintained as a second tracked copy of the public API.
- Replaced completed `docs/superpowers` implementation plans with concise
  architecture decision records under `docs/decisions`; legacy `docs/adr`
  locations now contain compatibility pointers only.

### Fixed

- DuckDB reprojection retains null-geometry records, attributes, and the geometry type
  of all-null or empty inputs instead of silently filtering records out.
- Nearest-neighbor analysis isolates internal row IDs from user fields, keeps input
  order, resolves distance ties by reference row order, and returns null matches for
  empty geometries or an empty reference layer without losing records.
- DuckDB map adapters reject results after input/output replacement, edits, CRS or
  byte/query-source changes, or a newer request to the same output. Independent outputs
  remain concurrent; examples now reuse stable context and source objects.
- Corrected eight stale API links, point/line styling type documentation, and the
  documented GitNexus status command.
- Transaction rollback now reverse-undoes captured in-place commands and reports
  undo failures, so mixed direct-edit and dataset-replacement transactions no
  longer leave partially applied edits behind.
- Direct reshape and split operations now reject stale queued plans, own their
  selection snapshots, undo composite changes atomically, preserve shared arcs,
  translate only live mini-dataset arcs, and retain source arc provenance after
  simplification. These fixes prevent selection drift, neighbour corruption,
  extra arc reuse, and partial multi-source commits.
- `fillRing()` now targets the correct hole in multipart features, reuses
  multi-arc boundaries safely, and does not manufacture an attribute record for
  layers without a data table.
- Restored all descriptor-backed DuckDB relation routes, including `overlaps`,
  `equals`, `crosses`, `covers`, `coveredBy`, `containsProperly`, `distance`, and
  `distanceWithin`, in both filter and attribute modes. Invalid distance values
  are again reported before geographic-CRS validation, and validation failures
  retain the DuckDB error kind and field metadata.
- Optional `@mapseekai/emap/arrow` and `@mapseekai/emap/duckdb` imports now resolve
  correctly in the examples and in consumer projects using modern TypeScript
  module resolution.
- Public declaration generation no longer leaks the internal
  `NormalizedDatasetCommit` type through `PreparedDatasetCommit`, and EPSG data
  constants no longer expand their full lookup tables into `.d.ts` files.
- Repaired the bilingual public API catalog and TypeDoc associations for newly
  added commands, fill-ring options, classification APIs, style expressions,
  and DuckDB SQL helpers.

### Security

- Rebuilt `SimplifyControl` dynamic form content with DOM APIs and runtime value
  validation instead of interpolating option values into `innerHTML`, removing
  the attribute-injection path available to untyped JavaScript callers.
- Hardened ZIP imports by upgrading `fflate` to `0.8.3`, rejecting
  case-insensitive duplicate basenames instead of silently overwriting
  Shapefile sidecars, and enforcing separate configurable 2 GiB compressed and
  uncompressed defaults before download, allocation, and extraction.
- Patched vulnerable runtime dependency chains for XML, ZIP, multipart form,
  protobuf schema, and query-string handling. Production auditing now fails
  closed for new, expired, non-documentation, critical, or unclassified findings;
  explicitly reviewed documentation-tool findings are kept in a dated allowlist.

### Documentation

- Reworked the root and bilingual documentation around the current source,
  layer, operation, interaction, control, selection, worker, error, Arrow,
  DuckDB, MapLibre, KML, FlatGeobuf, and compatibility contracts. The root
  README files now provide a compact entry point and defer detailed workflows to
  the documentation site.
- Consolidated the runnable-example inventory into one typed manifest used by
  Vite, the catalog UI, fixture loading, docs checks, and TypeDoc example links.
  The previous TypeScript AST parser and duplicate route list were removed.
- Simplified the TypeDoc plugin to internal-host filtering and runnable-example
  association; public API ownership and accidental root exports are now checked
  directly from source.

### Development

- Expanded pull-request and release gates to cover formatting, type checking,
  explicit public API surface checks, unit tests, production builds, bundle
  smoke checks, all DuckDB-Wasm integrations, documentation and example
  contracts, package dry runs, and production dependency auditing. DuckDB and
  browser suites run in independent jobs to keep core feedback fast.
- Added package-export existence checks, browser-runtime import checks, a minimum
  Node.js compatibility job, shared CanvasPainter test fixtures, and a
  reproducible security-audit policy with tests.
- Reduced repository maintenance state by removing tracked generated API files,
  shrinking duplicate README and planning content, simplifying documentation
  tooling, and preventing future EPSG declaration-size regressions.

## [0.8.1] - 2026-08-29

### Fixed

- MapLibre Style overlays now preserve top-level zoom-driven `step` and
  `interpolate` image expressions while namespacing sprite references, so
  OpenFreeMap Bright symbol layers pass native MapLibre validation.

## [0.8.0] - 2026-08-28

### Added

- MapLibre overlay services now accept complete Style v8 URLs or JSON, including
  managed sprite, glyph, source, layer, visibility, update, removal, error, and
  cancellation lifecycles. Overlay resources are namespaced, background layers
  are ignored, and conflicting glyph URLs are rejected deterministically.
- `map.ops.splitSelected({ cutter })` now splits the current same-source,
  same-layer selection: line features accept point or polyline cutters, while
  polygon features accept polyline cutters. Pieces copy the original attributes
  and replace the selection; `map.splitFeature` provides the interactive workflow.
- `map.ops.reshapeSelected({ line })` and the interactive `map.reshapeFeature`
  handler now reshape line and polygon features along a user-drawn line. Like
  QGIS, the sketch targets every feature it contacts directly;
  the `reshape-ring-part` example and editing guide document the workflow.
- `map.vertexEdit` now supports box-selecting vertices, Shift-additive box
  selection, group dragging, and Delete/Backspace batch deletion; the
  `reshape-ring-part` example demonstrates the workflow.
- `map.ops.addRing({ ring })` and `map.ops.deleteRing({ point })`, together
  with the `map.ringEdit` handler, now add and remove interior polygon rings.
  The sketch targets the containing polygon directly; holes are added there
  and removed by clicking inside them; the `reshape-ring-part` example
  and editing guide document the workflow.
- `map.ops.addPart({ coordinates })` and `map.ops.deletePart({ point,
  tolerance? })`, together with the `map.partEdit` handler, now add and remove
  independent line or polygon parts. Adding a part requires one selected
  target feature; deleting a part is selection-free, and removing a feature's
  last part deletes the whole feature; the `reshape-ring-part` example and
  editing guide document the workflow.
- `EditToolbar` now accepts `advancedTools: true` to expose built-in reshape,
  add/delete hole, and add/delete part controls.
- `HighlightStyle` gains `fillOpacity` so highlighted polygon interiors can
  render filled instead of outline-only; the `reshape-ring-part` example now
  fills its selection highlight.

### Changed

- Custom `MapshaperAdapter` implementations must implement the new arc
  insertion, polygon mosaic and ring normalization, shape metric, and arc
  cleanup methods: `appendArc`, `insertCutPoints`, `buildPolygonMosaic`,
  `splitSelfIntersectingPolygonRings`, `getShapeArea`, `getShapePerimeter`,
  `getShapeAnchor`, and `cleanArcReferences`. `ArcCutPoint` is now exported.

### Fixed

- Polygon editing validation now follows GEOS/OGC ring-contact semantics:
  rings that merely touch at an isolated point (e.g. a hole vertex snapped
  onto the shell by upstream simplification) no longer make a feature
  uneditable in `addRing`/`deleteRing`/`addPart`/`deletePart`; proper
  crossings and shared edges are still rejected.
- Ring editing no longer analyzes the whole dataset's ring topology per click:
  `addRing`/`deleteRing` prefilter features with a point-in-ring containment
  test and only run exterior grouping / segment extraction for candidates
  (feature scan dropped from 6.7s to 0.16s on a 3.6M-vertex land-use dataset).
- Shapefile-only imports (including ZIP bundles), TopoJSON and GeoParquet
  imports now restore tangent holes encoded inside one pinched polygon part
  before CRS normalization. Nested opposite-winding pieces remain holes;
  non-contained lobes are reoriented as separate exteriors instead of
  becoming orphan holes, so `addRing`/`deleteRing` match QGIS without losing
  geometry.
- Reshape, ring, and part editing no longer freeze the UI on complex polygons:
  segment-conflict validation now uses a Flatbush broad-phase index instead of
  O(S²) all-pairs scans, ring/part ops validate the geometry once per
  operation instead of twice, and ring/part sketch snapping rejects vertices
  outside the snap box before projecting.
- Reshaping a large polygon no longer stalls for seconds: new arcs are now
  written with one batched allocation (`MapshaperAdapter.appendArc`) instead of
  mapshaper's per-vertex insert, which copied the whole vertex table on every
  point.
- Reshape no longer silently skips a feature when the sketch continues past
  it: clip boundaries that land on a sketch vertex now snap to the exact
  vertex instead of emitting near-duplicate vertices that read as
  self-intersections.
- `map.ops.mergeSelected()` now performs a true polygon union that removes shared and
  overlap-internal boundaries without changing unselected geometry, and accepts a selected
  feature as the merged record's attribute source.
- `clickSelect` no longer consumes clicks while a modal edit mode (split, draw, …) is
  active, so `map.splitFeature` can place cutter points when both handlers are enabled.
- Splitting a closed ring line no longer yields one extra fragment: the trailing and
  leading pieces are now joined across the storage seam, so a ring cut at N points
  produces N pieces.

## [0.7.2] - 2026-08-24

### Fixed

- Vertex-edit overlays now retain 20% opacity for the default selection theme
  color, so hovering a shared topology node does not obscure its shared edge.

## [0.7.1] - 2026-08-24

### Fixed

- Detached `projectLayer` export now isolates CRS metadata and leaves the
  registered source dataset unchanged.

## [0.7.0] - 2026-08-24

### Added

- Source loading now provides a two-phase `preflightSource()` and
  `confirmSource()` workflow. Applications can parse and validate detached
  inputs, request missing CRS information without reading the data again, and
  confirm a single-use plan only after it is ready.
- The optional DuckDB module now supports six additional topological relation
  predicates: `overlaps`, `equals`, `crosses`, `covers`, `coveredBy`, and
  `containsProperly`. Each predicate is available through dataset filters,
  attribute helpers, and map-operation routing with target-first semantics.
- `createDuckDbRuntimeFromJsDelivr()` accepts `spatialExtensionUrls` for
  self-hosted DuckDB spatial extension files keyed by the selected `mvp`, `eh`,
  or optional `coi` bundle. The matching URL is fetched once and loaded from a
  fixed DuckDB in-memory file, so signed URLs and arbitrary filenames work
  without contacting DuckDB's extension repository on every session.
- DuckDB-Wasm spatial aggregate joins can now preserve a target layer while
  appending ordered `count`, `sum`, `avg`, `min`, and `max` results from a
  second dataset. The API supports ten spatial predicates and `left` or `inner`
  output modes, with dataset and map-operation entrypoints plus a runnable
  two-input example.
- Point layers now support the `circle-shape` paint property with circle,
  square, upward and downward triangles, diamond, pentagon, star, cross, X,
  hexagon, and octagon markers. A new runnable point-style example loads point
  data and demonstrates live shape, color, radius, opacity, and stroke updates.
- Line layers and polygon outlines now support device-pixel-aware
  `line-dasharray` values and named `line-dashstyle` presets. The new
  `arrow-dot` style renders batched directional markers with configurable
  screen-space spacing and size; the runnable line-style example exposes all
  solid, dashed, dotted, dash-dot, and directional controls.
- ZIP Shapefile imports can now load every `.shp` dataset in an archive as a
  separate layer. A new runnable Shapefile viewer supports archive-detected,
  preset, or custom input CRS selection before registration.
- Spherical measurement tools now report per-segment lengths and centroid-based
  polygon area totals, with runnable measurement examples and public APIs.
- DuckDB geometry, attribute, and spatial-relation operations now have
  dedicated runnable example routes with shared source, layer, CRS-recovery,
  and result-display behavior.

### Changed

- Dataset-replacement operations now run against isolated working copies,
  serialize per source, classify their effects centrally, and commit through one
  atomic path. Multi-source reprojection is likewise prepared before commit and
  is now one undoable history entry.
- Source registration is now awaitable and enforces one active map CRS:
  the first loaded source establishes the CRS, later imports normalize before
  commit, and map-wide reprojection keeps every registered source synchronized.
  Display-only CRS changes and per-source CRS divergence are rejected.
- Public source datasets and map camera state now expose read-only or cloned
  views. Layer specifications are a discriminated union, layer lookup is
  centralized in `LayerRegistry`, and source processing uses the unified
  `MapshaperAdapter` contract.
- The runnable-examples catalog now groups recipes into map/data,
  styling/interaction, editing, and analysis modules, with bilingual category
  navigation and search across titles, APIs, tags, and IDs.
- Runnable examples now open their exact bundled HTML in an in-page **View
  source** dialog and syntax-highlight it with Prism, without navigation or a
  runtime network request.
- Built-in Canvas colors, selection/edit overlays, controls, popups, and menus
  now resolve semantic Mapseek theme variables from each map host, including
  local and dark themes. Controls use a shared accessible SVG icon set, and the
  Home/reset action fits the current registered-source extent.
- The former point-layer example is now identified as a feature-to-point
  conversion example and demonstrates centroid, vertex, endpoint, and
  interpolated point generation from polygon and line inputs.

### Fixed

- TypeDoc generation now classifies intentionally internal symbols explicitly,
  resolves all public JSDoc links, and treats future documentation warnings as
  build failures.
- Feature-event filtering and one-shot registration now dispatch consistently,
  while source removal, map teardown, vertex context menus, and worker failures
  release their listeners, pending jobs, highlights, indexes, and caches.
- Transactions now wait for tracked asynchronous operations without leaking
  rejected cleanup promises, and destructive history barriers release obsolete
  command payloads while preserving one unavailable-history boundary.
- The DuckDB spatial-operations example now processes the live registered
  datasets instead of retaining original/display copies, and multi-input DuckDB
  operations align secondary datasets to the active input CRS.
- The DuckDB envelope example now imports and invokes its public helper
  correctly, instead of failing before the DuckDB runtime is initialized.
- DuckDB overlay functions now serialize their internal geometry results to
  standard WKB before crossing the Arrow boundary, so overlay outputs import as
  valid emap geometry.
- Internal source, layer, and feature lookups now use structured keys, so legal
  public IDs containing delimiters cannot alias visibility, selection, event,
  highlight, or render-cache state.
- Registering a source now clears undo/redo history (matching source removal),
  so undoing an earlier map reprojection can no longer strand newly added
  sources on a stale CRS. Normalization commits re-validate the owning
  registration and the active map CRS at the last moment, per-source
  reprojection of a managed source rechecks the owning map's CRS before
  committing, and map reprojection aborts when any registered source loads or
  the registry changes during preparation. Undo history is likewise dropped
  when a source loads data outside the command history. The DuckDB
  spatial-operations example re-applies a changed input CRS by re-importing
  the original upload through a fresh source registration, discarding stale
  outputs and in-flight results.

### Performance

- Point rendering culls offscreen features; line and polygon rendering reuse
  cached layer arc IDs and avoid hot-path iterator and array allocations.
- Full-frame timing no longer forces synchronous Canvas pixel readback.
  Attribute-only operations retain unchanged geometry, and bulk feature undo
  restores records in linear time.

## [0.6.0] - 2026-07-29

### Added

- A bilingual Docusaurus documentation site now covers installation, core
  concepts, sources and layers, topology, styling, camera control, selection,
  editing, events, data operations, formats, DuckDB, workers, recipes, and
  reference material.
- Generated TypeDoc API documentation is published inside the documentation
  bundle with local navigation, complete public-contract metadata, and links
  back to the matching guides and runnable examples.
- A canonical `@mapseekai/emap-examples` workspace now publishes runnable
  examples at stable `/mapseekai/emap/examples/` routes. The catalog includes
  getting-started maps, interaction and editing workflows, map operations,
  import/export, Worker usage, and DuckDB spatial processing.
- Vertex editing now provides topology-aware shared-node deletion and an
  undoable **Separate shared node** action that duplicates shared arcs and
  remaps only the selected feature.

### Changed

- The public package, repository, and documentation deployment moved from
  `zwishing` to `mapseekai`: install `@mapseekai/emap`, and use the
  `/mapseekai/emap/` documentation and examples base path.
- The optional Arrow integration has moved from `@mapseekai/emap/formats` to
  `@mapseekai/emap/arrow`, with source, declarations, bundles, examples, and API
  documentation renamed accordingly. The old module path is no longer exported.
- Legacy and generated example placeholders were replaced by canonical,
  metadata-driven routes using one shared runtime, shared branding, and
  packaged fixture manifests.
- The jsDelivr DuckDB-Wasm runtime now serializes Arrow tables to IPC streams
  before insertion, matching the browser DuckDB connection API. Bundled
  GeoJSON-based DuckDB examples now default their source CRS to `EPSG:4326`.

### Fixed

- Default Vitest runs now cap worker concurrency to avoid resource-driven test
  timeouts, while DuckDB-Wasm integration files run in isolated processes so
  blocking database instances cannot stall later files.
- The shared-node editing APIs are now cataloged in both documentation locales
  with complete public API metadata.
- Shared topology nodes can now be deleted as one node across shared edges or
  coordinate-matched features. Endpoint deletion inserts shared bridge arcs so
  polygon and polyline rendering keeps every surviving edge, while features
  below their geometry minimum are removed atomically.
- Shared-node classification now uses the vertex owned by the selected feature,
  ignores repeated nodes that occur only inside one feature, and remains stable
  when coincident-feature hit-test order changes.
- Opening the context menu no longer loses the pending shared-node separation
  when window-level pointer movement clears hover state. The selected feature,
  node coordinates, and detached vertex IDs are restored after the menu action.
- Vertex snapping now promotes a node to a shared topology node after it lands
  on another feature vertex, and clears stale detached-node state when a
  separated node is snapped back onto another feature.
- Runnable examples now recover cleanly from runtime failures, keep box and
  lasso selection modes mutually exclusive, and load GeoParquet starter data
  at the published route.
- `StatusControl` now displays Mapshaper CRS aliases such as `webmercator` and
  `wgs84` as canonical `EPSG:3857` and `EPSG:4326` identifiers.

## [0.5.0] - 2026-07-22

### Added

- Optional `@mapseekai/emap/duckdb` browser module, powered by DuckDB-Wasm and its spatial extension. It provides Arrow-backed dataset processing, GeoParquet byte queries, unary geometry operations, geometry-derived attributes, spatial relations, and overlay operations without adding DuckDB to the core bundle.

### Fixed

- `@mapseekai/emap/style.css` now resolves its TypeScript declaration through both modern conditional exports and legacy Node-style module resolution.

## [0.4.0] - 2026-06-10

### Performance

- Large topology navigation now follows a stronger fast-nav strategy: slow
  pan/zoom interactions transform the last committed canvas frame, mark a
  settle redraw as pending, and defer the real redraw until interaction settle
  without synchronously blocking pointer-up / wheel-end handlers.
- Full redraw timing now includes a one-pixel Canvas readback flush when the
  browser exposes `getImageData()`. This makes the scheduler account for the
  real Canvas Commit cost that dominates large datasets instead of measuring
  only JavaScript path construction.
- Pending settle redraws are tracked separately from normal redraws. A new nav
  frame can supersede an obsolete settle redraw during continued interaction,
  while ordinary data/style redraws are still preserved.
- Line and polygon-outline rendering now bounds `drawArcs()` batches by both
  arc count and vertex count, reducing worst-case `stroke()` / Canvas Commit
  stalls when a few arcs contain many vertices.
- Polygon fill rendering now filters offscreen polygon parts by viewport bounds
  before path iteration, batches by vertex budget, and avoids per-ring
  `closePath()` calls.
- Fill-only polygon layers with `line-width: 0` now skip outline arc-flag
  construction and stroke rendering entirely.
- Near-full-extent rendering still applies tiny-arc and viewport arc filtering,
  preventing dense datasets from sending every invisible or subpixel segment to
  Canvas.

### Fixed

- Vertex drag snapping and edit-node rendering now stay bounded to the current
  view/cursor area on large datasets, avoiding unbounded vertex scans and
  `Set maximum size exceeded` failures during edit interactions.

## [0.3.7] - 2026-06-07

### Fixed

- Large point datasets no longer freeze the renderer. `CanvasPainter.drawPoints()`
  accumulated every point into one Canvas2D path and filled it once, which is
  super-linear in Skia (an 80k-point fill measured ~18s and blocked the main
  thread, so the layer appeared not to render). It now flushes the path every
  100 points like `drawArcs()` / `drawPaths()`, keeping render time linear
  (~200ms at 200k points).
- Point sources whose extent has zero area (a single point, or coincident
  points) now produce a finite camera transform. `Bounds.fillOut()` expands a
  degenerate (zero width/height) extent to the target viewport aspect instead
  of deriving a `NaN` transform, so single-point datasets render centered.

## [0.3.6] - 2026-06-01

### Added

- `vertexEdit` and `transformFeature` now accept `layers?: string[]`, matching
  the selection handlers' layer-filter option so app-level edit filters can
  constrain both selection and editing hit-tests.
- Standard EPSG CRS inputs now resolve through `epsg-index` to Proj.4 before
  being handed to mapshaper / mproj, so the UI CRS picker can pass values like
  `EPSG:4490` and `EPSG:32633` to `map.ops.projectLayer()` and `map.reproject()`.
- Biome is now the project formatting baseline, with `format` and
  `format:check` npm scripts included in the release verification chain.

### Fixed

- `TopologySource.setData()` now derives import filenames from root-relative
  and other relative URLs without throwing, so browser calls like
  `setData('/data/roads.geojson')` keep the correct file extension for
  mapshaper import.
- Worker-backed mapshaper operations now clean up pending job state if
  `Worker.postMessage()` throws synchronously, preventing stuck promises and
  stale worker load accounting after clone/transfer failures.
- Worker results now transfer packed binary buffers back to the main thread
  instead of cloning them, reducing memory pressure on large dataset
  operations.
- `DrawFeatureControl` now unregisters its `editmodechange` listener on
  removal, and delegated feature hover state is cleared when the last
  `feature:*` listener is removed, avoiding stale event/control state after
  teardown.
- `BasemapControl` now guards asynchronous MapLibre initialization against
  `onRemove()` races and clears container/style references during teardown.
- Feature hit-testing now routes mapshaper geometry helpers through the
  `MapshaperAdapter` boundary instead of importing `mapshaper` directly from
  `FeatureQuery`.
- `dissolveLayer`, `linesLayer`, `joinTable`, `unionLayers`, and `divideLayer`
  now reject invalid field lists with structured validation errors instead of
  silently dropping bad field names and running a partial command.
- Painter interfaces now use the shared mapshaper shape types instead of
  `any[]`, tightening the renderer contract without changing rendering
  behaviour.
- `map.reproject()` now normalizes common EPSG aliases before calling mapshaper
  (`EPSG:3857` / `EPSG:900913` / `EPSG:102100` to `webmercator`,
  `EPSG:4326` to `wgs84`), avoiding browser `+init=epsg:*` lookup failures.
- `map.reproject()` now clears spatial indexes after reprojection so
  click/box/lasso hit-testing rebuilds against the new coordinate space.
- `map.reproject()` continues to reset the viewport initial line-scale state
  before fitting the reprojected extent, preventing outline widths from drifting
  after switching between degree- and meter-based CRS values.

## [0.3.5] - 2026-05-27

### Changed

- `normalizeCrsString` now preserves the original case of non-EPSG inputs
  instead of upper-casing everything. EPSG codes still normalize to
  `EPSG:NNNN`; passthrough values (Proj.4 strings, mapshaper aliases) keep
  their case so case-sensitive tokens like `+proj=utm` survive intact.

### Fixed

- `inferFromPrj` now recognizes ESRI's `WGS 1984 Web Mercator (auxiliary
  sphere)` WKT spelling and `Web Mercator` with a space, both of which
  previously fell through to the `EPSG:4326` default.

### Examples

- Added `test/examples/crs-switch.html` for one-click switching between WGS84,
  CGCS2000, Beijing 1954, Xi'an 1980, Lambert / Albers / Gauss-Krüger
  projections for China, and world projections (Robinson, Natural Earth,
  Winkel Tripel) on a built-in China dataset. Demonstrates `map.ops.projectLayer`
  and CRS-only history sync.
- Fixed `test/examples/project.html` preset list: `natural-earth` to
  `natearth`, `winkel3` to `wintri` (mapshaper's actual alias names).

## [0.3.3] - 2026-05-24

### Performance

- Slow pan/wheel navigation now reuses the previous rendered canvas frame via
  CSS transform while a full redraw is deferred until interaction end. The
  scheduler avoids synchronous canvas readback, preventing the zoom jank seen
  with `getImageData()`-based frame timing.
- Canvas stroke batching now flushes paths every 100 arcs/paths instead of 25,
  matching mapshaper's lower-overhead draw cadence for large topology renders.
- Viewport arc filtering skips per-arc checks near full extent and raises the
  minimum visible path threshold to 0.35px, reducing redraw work without
  changing zoomed-in detail.
- `DrawFeatureHandler._findSnapTarget` now filters candidate vertices and arc
  segments by a world-space bbox derived from the cursor's pixel `snapThreshold`,
  skipping `project()`/`hypot()` on points that cannot win. Removes the per-frame
  O(N) cost over the entire `xx/yy` arrays on large topologies, making snapping
  responsive on datasets with hundreds of thousands of vertices.

## [0.3.2] - 2026-05-23

### Added

- `EditToolbar` now accepts explicit `controls`, allowing examples and apps to
  compose toolbar buttons directly from existing UI controls.
- Added `draw-snap-clear.html` to demonstrate that draw snapping markers clear
  as soon as the cursor leaves the configured threshold.

### Changed

- Renamed the batch snapping example from `snap.html` to `snap-layer.html` to
  make its `snapLayer` purpose explicit.
- Upgraded the direct `mproj` dependency to `^0.1.2` while keeping the browser
  bundle self-contained.

### Fixed

- Draw snapping now clears stale snap overlays when the cursor moves outside the
  snap threshold before the first vertex is placed.
- Vertex editing can snap dragged nodes to other features' vertices or edges,
  controlled by `snapThreshold`, `snapToVertex`, and `snapToEdge`.
- `DrawFeatureControl` reapplies its own handler options when switching between
  draw buttons in a shared toolbar.
- `projectLayer` normalizes common EPSG aliases (`EPSG:3857`, `EPSG:900913`,
  `EPSG:102100`, `EPSG:4326`) to mapshaper's browser-safe CRS names.

## [0.3.1] - 2026-05-21

### Changed

- `boxSelect` now behaves like an active selection tool by default: plain
  left-drag starts a rectangular selection and replaces the previous selection,
  while `Shift`+drag adds to the existing selection and `Shift`+`Alt`+drag
  toggles matching features.
- `transform` edit mode keeps map panning available outside already-selected
  features; dragging selected features still starts a transform session.
- When pan or translate-transform mode is active and the pointer hovers an
  already-selected feature, the canvas cursor now switches to `move`; active
  map dragging still uses `grabbing`.

## [0.3.0] - 2026-05-21

### Added

- DX Phase 1 (toward 0.3.0): added the `Handler` interface and `HandlerManager`. Pan
  and wheel interactions are now named handlers (`map.dragPan` and
  `map.scrollZoom`) with `enable()`, `disable()`, `isEnabled()`, and
  `setOptions()`, so callers can toggle individual interactions without
  reaching into private internals. Default behavior (`interactive` unset or
  `true`) is unchanged and all existing tests pass identically. One intentional
  fix makes `MapOptions.interactive: false` functional by disabling pan and
  zoom, instead of leaving it as an unwired no-op. See
  `docs/superpowers/specs/2026-05-17-emap-maplibre-dx-design.md`.
- DX Phase 2a (toward 0.3.0): `HandlerManager` is now the single pointer-event
  arbiter (`attach`/`detach`, `NormalizedPointerEvent`, and priority-ordered
  dispatch with exclusive-gesture locking). `dragPan` pans via `handlePointer`
  and owns no DOM listeners; the old `src/engine/core/drag-pan-handler.ts`
  module is removed. Pan behavior is unchanged, and this establishes the seam
  for Phase 2b selection handlers.
- DX Phase 2b (toward 0.3.0): added three opt-in selection handlers:
  `map.clickSelect`, `map.boxSelect`, and `map.lassoSelect`, each implementing
  `Handler` (`enable`, `disable`, `isEnabled`, `setOptions`, `getOptions`).
  Driven by the Phase 2a pointer arbiter, `boxSelect` and `lassoSelect` sit
  above `dragPan` so `Shift`+drag selects instead of panning when enabled, with
  no `addControl` call needed. A shared `resolveMode` helper (with a
  configurable modifier-to-`SelectMode` table) and a shared `select-geometry`
  module replace the duplicated `_modeFromEvent` helpers. `boxSelect` and
  `lassoSelect` are mutually exclusive, so `enable()` throws if the other is
  already on. All three handlers are disabled by default, so `new Emap()`
  behavior and legacy `BoxSelectControl`/`LassoSelectControl` remain unchanged.
- DX Phase 2c (toward 0.3.0): `BoxSelectControl` and `LassoSelectControl` are
  now button-only thin wrappers over `map.boxSelect` and `map.lassoSelect`,
  deleting roughly 490 lines of duplicated listener, overlay, hit-test, and
  selection code. Their public class, constructor options, 0×0 anchor DOM,
  selection behavior, and dashed lasso style (`strokeDasharray`, default
  `'4 3'`) are unchanged. Adding both controls now surfaces the handlers'
  mutual-exclusivity error instead of silently conflicting. Duplicated types now
  have a single declaration each with re-export shims: `SelectMode` in
  `core/handlers/select-mode`, `BoxSelectStyle` in `core/handlers/box-select`,
  and `LassoSelectStyle`/`LassoStyle` in `core/handlers/lasso-select`
  (`LassoStyle` now accepts optional `strokeDasharray`). Every public import
  path and arbiter dispatch rule stays unchanged.
- DX Phase 3 (toward 0.3.0): added delegated feature events via
  `map.on('feature:click'|'feature:hover'|'feature:enter'|'feature:leave', { source?, layers? }?, cb)`.
  Fed by the Phase 2a pointer arbiter, hit-testing reuses `FeatureQuery` and
  stays decoupled from selection. The pointer sink installs lazily, so there is
  no runtime cost when no `feature:*` listener is registered. This replaces
  manual `mousemove` polling and highlight syncing with `map.on('feature:enter',
  {}, e => map.setHighlightedFeatures([e.ref]))` and `map.on('feature:leave',
  {}, () => map.clearHighlightedFeatures())`.
- DX Phase 4 (toward 0.3.0): added the emap design-token namespace in
  `controls.css`, declaring 9 `--emap-*` custom properties on `:root` (`accent`,
  `accent-soft`, `surface-bg`, `surface-border`, `surface-shadow`, `radius`,
  `hover-bg`, `danger`, and `font`) defaulted to the existing literal values.
  The vertex-edit right-click menu ("删除节点") migrated from inline styles
  and JS `mouseenter`/`mouseleave` hover toggles to `.emap-ctx-menu` and
  `.emap-ctx-menu-item` rules using these tokens. Default rendering is
  identical, while themers can override `--emap-*` on `:root` or a parent
  element. Existing controls keep their current literal styles for now.
- DX Phase 5 (toward 0.3.0): vertex editing is now the arbiter-driven
  `map.vertexEdit` handler (`enable`, `disable`, `isEnabled`, `setOptions`,
  `getOptions`), usable without `addControl`. The arbiter gained a `contextmenu`
  event kind for right-click vertex deletion. `VertexEditControl` is now a
  button-only wrapper over `map.vertexEdit`, keeping its public class,
  constructor options, button DOM, `editmodechange` and edit-mode behavior, undo
  commands, and `vertex_moved` event identical. It is disabled by default, so
  `new Emap()` behavior is unchanged.
- DX Phase 6 (toward 0.3.0): feature drawing is now the arbiter-driven
  `map.drawFeature` handler (`enable`, `disable`, `isEnabled`, `setOptions`,
  `getOptions`), usable without `addControl`. The arbiter gained a `dblclick`
  event kind to finish polylines and polygons, and `Escape`-to-cancel runs in a
  handler-owned key listener. `enable()` throws if `source` or `type` are
  unset. `DrawFeatureControl` is now a button-only wrapper over `map.drawFeature`,
  keeping its public class, constructor options (including `icon`), button DOM,
  `feature_created` event, `FeatureCreateCommand`, and cross-mode
  auto-deactivation identical. It is disabled and unconfigured by default, so
  `new Emap()` behavior is unchanged.
- DX Phase 7 (toward 0.3.0): feature transform is now the arbiter-driven modal
  `map.transformFeature` handler (`setOptions({ mode: 'translate'|'rotate'|'scale' })`,
  `enable`, `disable`, `isEnabled`, `getOptions`). Selection delegates to
  `clickSelect` (click replaces, Shift+click adds, clicking empty space
  clears). `transformFeature` owns no selection logic and press-drags
  already-selected features: `pointerdown` over a selected feature opens the
  matching `editSession`, drag streams the delta, `pointerup` commits one undo
  entry, and `Escape` cancels. `EditMode` gained `'transform'`, sharing the
  modal pan-disable, `editmodechange`, and cross-deactivation rules with
  `vertexEdit` and `drawFeature`. The headless `map.editSession` API is
  unchanged. Disabled by default, so `new Emap()` behavior is unchanged;
  `feature-translate` and `feature-rotate-scale` examples now use the single-line
  configuration.
- DX Phase 8 (toward 0.3.0): added delegated `map.on('mousemove', cb)` events
  with `{ point, mapCoord, originalEvent }` payloads (exported as
  `PointerMoveEvent`), fed by the Phase 2a pointer arbiter through the shared
  lazy sink. `StatusControl` now subscribes to this delegated event instead of
  binding a raw canvas `mousemove` listener, keeping its public class, options,
  DOM, and coordinate formatting identical. There is zero cost when no
  `mousemove` or `feature:*` listener is registered. As an intentional change,
  coordinate readouts pause during an exclusive pan or drag gesture (matching
  `feature:hover`) and resume on release. Disabled-by-default `new Emap()`
  behavior is unchanged.
- DX Phase 9 (toward 0.3.0): added a MapLibre-parity camera API with
  `map.jumpTo`, `setCenter`, `setZoom`, `easeTo`, `panTo`, `panBy`, `zoomTo`,
  van-Wijk parabolic `flyTo`, `fitBounds`, and `stop` (all chainable, returning
  `this`), built on `Tween` and `Viewport`. Camera transitions fire
  `movestart`/`move`/`moveend` and `zoomstart`/`zoom`/`zoomend` events. Camera
  state is `{ center, scale }`, where `center` uses projected/data coordinates
  matching Phase 8 `mapCoord`; `zoom` is an optional Web-Mercator convenience
  using the inverse of `Projection.getScale` (non-Web-Mercator CRSs pass
  `{ scale }`). The camera keeps a 2D view with fixed bearing and pitch. A new
  camera call or user pan/wheel interrupts any running animation and still fires
  `moveend`. `getCenter`, `getZoom`, `setExtent`, `reset`, `zoomIn`, and
  `zoomOut` are unchanged, and no animations run until a camera method is
  called.
- DX Phase 10 (toward 0.3.0): added typed `EmapEventMap` so `map.on`, `off`,
  and `once` provide event-name autocomplete and payload inference for the
  camera lifecycle (`movestart`/`move`/`moveend`/`zoomstart`/`zoom`/`zoomend`)
  plus `data`, `error`, `selectionchange`, `historychange`, `editmodechange`,
  `crschange`, `resize`, and `validationfailed`. `EmapEventMap` is an
  augmentable `interface` supporting `declare module` for custom events, and
  unknown event names still compile. Exported `EmapEventMap` and `CameraEvent`
  with no runtime changes.
- DX Phase 11 (toward 0.3.0): added per-handler cursor arbitration. Each
  `Handler` can implement `getCursor(): string | null`, and `HandlerManager`
  resolves one effective cursor (active gesture, then priority order, then
  default) and writes it to the map element via `refreshCursor()` and on each
  dispatch. This adds `grab`/`grabbing` pan cursors and the draw crosshair, and
  removes the old `.emap-edit-active` and `.emap-draw-active` CSS-class
  mechanisms without changing dispatch or priority rules.

### Changed

- **Widened `LassoStyle` (additive, backward-compatible).** The public
  `LassoStyle` type (`@mapseekai/emap` index, from `core/handlers/lasso-select`)
  gained an optional `strokeDasharray?: string` field (default `'4 3'`).
  Existing 3-field values remain assignable, and callers passing
  `strokeDasharray` to a lasso handler or control get the dashed visual
  previously restricted to `LassoSelectControl`.
- **Adding `BoxSelectControl` and `LassoSelectControl` together now throws.**
  The Phase 2b handlers are mutually exclusive (`enable()` throws `cannot enable
  boxSelect: lassoSelect is enabled`). The legacy controls silently coexisted
  with undefined behavior; the Phase 2c wrappers surface the conflict. Install
  only one, or call `map.boxSelect.disable()` before enabling the other (see
  `test/examples/lasso-select.html`).
- Release metadata now targets `0.3.0`, matching the handler-centric public API
  documented in the README and project documentation.

### Fixed

- Made the bundle self-contained smoke test portable on Windows by resolving
  local CLI shims through `cmd /c`, adding explicit `esbuild` dev dependency
  coverage, and relaxing the GeoJSON bundle-load timeout for slower full-suite
  runs.
- Completed the typed event surface: `EmapEventMap` now includes the delegated
  `mousemove` and `feature:*` events, so facade authors can index the event map
  for those 0.3.0 APIs instead of relying only on `map.on(...)` overloads.

### Documentation

- Added third-party release guidance: static asset deployment, full custom
  box-selection wiring without bundled controls, known limitations, API
  stability boundaries, and a release checklist.
- Refreshed the project documentation for the current handler-centric public
  API: rewrote `README.md` around third-party integration, headless handler
  usage, custom UI patterns, feature events, editing, worker setup, theming,
  and built-in controls; consolidated the capability matrix at the package
  root. Removed the mandatory OpenSpec workflow instructions from `AGENTS.md`
  and `CLAUDE.md`, keeping them focused on current project architecture and
  contribution rules.
- Documented the explicit 0.2.0 loading contract: `setData()` resolves only
  after the dataset is populated and `data{reason:'load'}` has fired, and
  `map.addSource()` is order-independent (back-fills an already-loaded
  source). Added a troubleshooting note explaining that a blank map with no
  error after upgrading to 0.2.0 indicates a stale pre-0.2.0 install, not an
  emap defect (verified on a reopened Friction #9 report, where the published
  0.2.0 runtime settles the promise after the data event).
- Updated all 41 `test/examples/*.html` files to `await source.setData(...)`,
  then `map.addSource(...)`, then `map.setExtent(...)` in a `try/catch`,
  replacing the older event-driven `source.on('data'/'error')` load pattern.
  Examples now match the README loading contract verbatim, keeping per-file
  status text, post-load logic, and multi-file or Promise-wrapper variants.

### Tested

- Added `src/engine/map/setdata-addsource-ordering.test.ts`, proving that both
  `addSource` before `await setData` and `await setData` before `addSource`
  populate the dataset before the promise resolves and schedule a render.

## [0.2.0] - 2026-05-17

### Changed

- **Breaking.** `TopologySource.setData()` now returns
  `Promise<TopologySource>` instead of `this`. It resolves once the import
  completes and rejects if it fails, so `await source.setData(...)` waits for
  the dataset. Previously `await` resolved on the next microtask before the
  data existed, leaving the map blank. The `data` and `error` events still fire
  for event-driven consumers, and last-write-wins semantics remain (a
  superseded call's promise resolves early so awaiting it never hangs). Fluent
  chaining off the return value (`source.setData(x).getLayers()`) no longer
  works; `await` first. `fromUrl` and `fromBytes` now delegate to the
  awaitable `setData` internally.
- `TopologySource.getLayers()` is now typed `MapshaperLayer[]` instead of
  `any[]`, so `name` and `geometry_type` are reachable without an `any` cast.
  Runtime behavior is unchanged.

### Fixed

- Fixed `test/examples/*.html` (`box-select`, `draw-snap-edge`,
  `lasso-select`, `polygon-fill`) passing camelCase `sourceLayer` to
  `addLayer` specs. `LayerSpecification` reads only `'source-layer'`, so the
  camelCase key was ignored and resolution fell back to the first layer, which
  broke `polygon-fill` layer targeting.
- Fixed `npm run dev-build`, where the `prefer-browser-mapshaper-modules`
  Rollup plugin only matched the terser-minified ternary form of mapshaper's
  module loader. Because terser does not run in dev builds, it threw `Unable to
  patch mapshaper module loader` and broke `dist/emap-dev.js` across
  `test/examples/*.html`. Added a second pattern matching the unminified
  `if / else-if / else` loader block so dev and prod builds both prefer
  `window.modules` over `require`.

## [0.1.3] - 2026-05-17

### Fixed

- Made the browser mapshaper vendor loader prefer `window.modules` before any
  bundler-injected `require` shim. This closes the remaining Vite dev
  dep-optimizer failure where esbuild could make `require` truthy and trigger
  `Dynamic require of "iconv-lite" is not supported` on file upload.
- Added an esbuild pre-bundle smoke test for the shipped ESM entry so this
  Vite dev failure mode is covered in CI.

## [0.1.2] - 2026-05-16

### Fixed

- `import "@mapseekai/emap"` is now self-contained in any browser bundler.
  mapshaper is no longer routed through CommonJS in the ESM build (which could
  emit a dead `require("adm-zip")` and a runtime-throwing `iconv-lite` helper);
  it ships as a sibling ES module `dist/mapshaper-vendor.mjs` that `dist/emap.mjs`
  imports by relative path. This supersedes the 0.1.1 inlining approach, so
  consumers can remove any `mapshaper` browser alias, `Buffer` polyfill, or
  workaround tests.

## [0.1.1] - 2026-05-16

### Added

- Exported `MapOptions` from the package root for typed constructor options.
- Added `TopologySource.fromBytes(...)` for in-memory file and upload flows.
- Documented bundler, stylesheet, and worker asset integration for
  `@mapseekai/emap`.

### Fixed

- Bundled mapshaper into the browser ESM entry so Vite/esbuild consumers no
  longer need an app-level `Buffer` polyfill for local file parsing. (Interim
  approach, superseded in 0.1.2 by an externalized sibling ESM vendor.)
- Changed `BasemapControl` to load MapLibre on demand instead of pulling it
  into the root entry at import time.
- Corrected README package names and worker option examples.

## [0.1.0] - 2026-05-16

Initial public release.

### Added

- Topology-based rendering of Mapshaper datasets to HTML5 Canvas 2D with
  shared-arc reuse, batched-stroke optimization, and level-of-detail for
  large datasets.
- Multi-format loaders: GeoJSON, TopoJSON, ZIP Shapefile (with per-archive
  resource limits).
- Interactive editing: pan, wheel-zoom, hover, plus vertex / feature /
  topology-aware editing.
- 30+ data operations under `emap.ops.*` (clip, erase, dissolve, buffer,
  simplify, project, snap, clean, mosaic, union, divide, …).
- Off-thread execution via `MapshaperWorkerPool` with command-family-aware
  worker routing.
- Undo / redo with command coalescing, dataset-replace barriers, and
  structured `OpResult` errors.
- Selection model (single / multi / box / lasso) and session snapshot
  pack / unpack.
- Geographic projections (EPSG / WKT / Proj.4 / mproj).
- Built-in UI controls: navigation, status, basemap, vertex edit, feature
  draw, history, box / lasso selection, simplify.
- Distributed control stylesheet as `dist/emap.css` (importable via
  `@mapseekai/emap/style.css`).

[Unreleased]: https://github.com/mapseekai/emap/compare/v0.19.1...HEAD
[0.19.1]: https://github.com/mapseekai/emap/compare/v0.19.0...v0.19.1
[0.19.0]: https://github.com/mapseekai/emap/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/mapseekai/emap/compare/v0.17.1...v0.18.0
[0.17.1]: https://github.com/mapseekai/emap/compare/v0.17.0...v0.17.1
[0.17.0]: https://github.com/mapseekai/emap/compare/v0.16.5...v0.17.0
[0.16.5]: https://github.com/mapseekai/emap/compare/v0.16.4...v0.16.5
[0.16.4]: https://github.com/mapseekai/emap/compare/v0.16.3...v0.16.4
[0.16.3]: https://github.com/mapseekai/emap/compare/v0.16.2...v0.16.3
[0.16.2]: https://github.com/mapseekai/emap/compare/v0.16.1...v0.16.2
[0.16.1]: https://github.com/mapseekai/emap/compare/v0.16.0...v0.16.1
[0.16.0]: https://github.com/mapseekai/emap/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/mapseekai/emap/compare/v0.14.3...v0.15.0
[0.14.3]: https://github.com/mapseekai/emap/compare/v0.14.2...v0.14.3
[0.14.2]: https://github.com/mapseekai/emap/compare/v0.14.1...v0.14.2
[0.14.1]: https://github.com/mapseekai/emap/compare/v0.14.0...v0.14.1
[0.14.0]: https://github.com/mapseekai/emap/compare/v0.13.1...v0.14.0
[0.11.2]: https://github.com/mapseekai/emap/compare/v0.11.1...v0.11.2
[0.10.0]: https://github.com/mapseekai/emap/compare/v0.9.2...v0.10.0
[0.9.2]: https://github.com/mapseekai/emap/compare/v0.9.1...v0.9.2
[0.9.1]: https://github.com/mapseekai/emap/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/mapseekai/emap/compare/v0.8.1...v0.9.0
[0.8.1]: https://github.com/mapseekai/emap/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/mapseekai/emap/compare/v0.7.2...v0.8.0
[0.7.2]: https://github.com/mapseekai/emap/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/mapseekai/emap/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/mapseekai/emap/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/mapseekai/emap/compare/0c7ef115bbbb6d59829cd244c683f65ef38f39cd...v0.6.0
[0.5.0]: https://github.com/mapseekai/emap/compare/v0.4.0...0c7ef115bbbb6d59829cd244c683f65ef38f39cd
[0.4.0]: https://github.com/mapseekai/emap/compare/v0.3.6...v0.4.0
[0.3.7]: https://github.com/mapseekai/emap/compare/v0.3.6...v0.3.7
[0.3.6]: https://github.com/mapseekai/emap/compare/v0.3.5...v0.3.6
[0.3.5]: https://github.com/mapseekai/emap/compare/v0.3.3...v0.3.5
[0.3.3]: https://github.com/mapseekai/emap/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/mapseekai/emap/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/mapseekai/emap/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/mapseekai/emap/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/mapseekai/emap/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/mapseekai/emap/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/mapseekai/emap/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/mapseekai/emap/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/mapseekai/emap/releases/tag/v0.1.0
