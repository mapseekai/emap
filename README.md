# Emap

<p align="center">
  <img src="packages/examples/public/emap.svg" alt="Emap logo" width="144" />
</p>

[简体中文](README.zh-CN.md)

`@mapseekai/emap` is a browser-only TypeScript engine for rendering, querying, analyzing, and editing topology-oriented vector data. It stores layers in mapshaper topology structures, renders with Canvas2D, WebGL2 (default), or WebGPU, and runs data processing and interaction locally in the browser.

## Capabilities

- **Vector formats:** GeoJSON, TopoJSON, Shapefile ZIP, KML, and MSX snapshots built in; GeoArrow and GeoParquet via `@mapseekai/emap/arrow`; multi-layer GeoPackage with shared topology via `@mapseekai/emap/geopackage`.
- **Layers and rendering:** `fill`, `line`, and `circle` layers on Canvas2D, WebGL2, or WebGPU with viewport culling, simplification-aware display arcs, and attribute-driven fill buckets. See the [renderer guide](docs/renderer-backends.md).
- **Symbols and labels:** Attribute expressions, classified colors, dashed/arrowed lines, point markers, MapLibre PBF glyph labels, and image symbols. See [symbols and labels](docs/symbols-and-labels.md).
- **Local raster:** Worker-based GeoTIFF/BigTIFF window reads, pyramids, band selection, and progressive display via `@mapseekai/emap/geotiff` (plus native GPU numeric texture paths in [GPU raster](docs/raster-gpu.md)).
- **Editing and history:** Select, draw, translate, rotate, scale, split, merge, reshape, auto-complete polygons, and edit vertices, rings, holes, and multipart geometry—with undo, redo, transactions, validation, and selection restoration.
- **Dataset operations:** `map.ops` exposes clip, erase, dissolve, buffer, filter, simplify, classify, join, projection, repair, and ring/part operations (see `MapshaperOps` in the API reference). Operations can offload to Web Workers with stale-result protection; see [worker runtime](docs/worker-runtime.md).
- **SQL and spatial analysis:** Typed DuckDB-Wasm SQL and spatial operations via `@mapseekai/emap/duckdb`.
- **Basemaps:** Optional MapLibre integration (`@mapseekai/emap/maplibre`) for raster/vector basemaps and online overlays while emap owns editable layers.

| Workflow | Capabilities |
| --- | --- |
| Local data viewer | Multi-format import, multi-source layers, extent fitting, attribute inspection, export |
| Interactive map editor | Selection, snapping, drawing, vertex/ring editing, validation, undo/redo, transactions |
| Thematic map | Classification, style expressions, online SDF labels, image symbols, visibility filters |
| Browser GIS analysis | Typed `map.ops`, projections, table joins, DuckDB spatial toolbox |
| Mixed vector/raster workspace | Editable vector layers, GeoTIFF windows/bands, MapLibre basemaps |
| Extensible application | Cordis services/plugins, presets, controls, events, typed AI capability registration |

## Install

```bash
pnpm add @mapseekai/emap
```

`maplibre-gl` is a required peer for public types; npm and pnpm normally install it automatically. Register `mapLibrePlugin` to enable online basemaps.

Import the core module and stylesheet:

```ts
import { Emap, TopologySource } from '@mapseekai/emap';
import '@mapseekai/emap/style.css';
```

Configure bundler-based TypeScript resolution:

```json
{
  "compilerOptions": {
    "module": "ESNext",
    "moduleResolution": "Bundler"
  }
}
```

## Quick start

Give the map container explicit dimensions:

```html
<div id="map" style="width: 100%; height: 480px"></div>
```

```ts
import { Emap, TopologySource } from '@mapseekai/emap';
import '@mapseekai/emap/style.css';

const map = await Emap.create({
  container: 'map',
  renderer: 'webgl2', // Default; also accepts 'canvas2d' and 'webgpu'
  expressionPolicy: 'disabled',
});

const source = await TopologySource.fromUrl('districts', '/data/districts.geojson');
await map.addSource('districts', source);

map.addLayer({
  id: 'district-fill',
  type: 'fill',
  source: 'districts',
  paint: {
    'fill-color': '#60a5fa',
    'fill-opacity': 0.45,
  },
});

map.addLayer({
  id: 'district-outline',
  type: 'line',
  source: 'districts',
  paint: {
    'line-color': '#1e3a8a',
    'line-width': 1.5,
  },
});

map.setExtent(source.getExtent());
```

Dispose the map when its host view unmounts:

```ts
await map.dispose();
```

## Loading local data

Load browser-selected files with `TopologySource.fromBytes()` after checking `file.size`:

```ts
const file = input.files?.[0];
if (!file) throw new Error('Choose a file first');

const maxUploadBytes = 100 * 1024 * 1024;
if (file.size > maxUploadBytes) throw new Error('The file exceeds the upload limit');

const source = await TopologySource.fromBytes('upload', await file.arrayBuffer(), {
  filename: file.name,
  resourceLimits: { maxInputBytes: maxUploadBytes },
  zipLimits: {
    maxCompressedBytes: maxUploadBytes,
    maxBytes: 500 * 1024 * 1024,
    maxEntries: 2_000,
    maxRatio: 100,
  },
});
```

`resourceLimits.maxInputBytes` caps supplied bytes, and `zipLimits` bounds ZIP compression and expansion (defaults: 2 GiB compressed, 2 GiB total uncompressed). Archive entries must have unique basenames; duplicates fail validation explicitly.

## Editing and history

Handlers own gesture state; commands own reversible mutations:

```ts
map.vertexEdit.enable();

if (map.canUndo()) map.undo();
if (map.canRedo()) map.redo();
```

Use `map.vertexEdit.setOptions({ hoverVertexRadius: 9, hoverVertexColor: '#2563eb' })`
to customize the circle shown over an existing vertex. The radius is in CSS pixels
(default 8), and the default color follows the Emap primary theme. Pass `null` for
either option to restore its default. Ordinary dots, selected vertices, insertion
markers, and hit-testing and snapping tolerances are unchanged.

Group multi-step operations in a transaction when they must commit or roll back atomically:

```ts
import type { Emap } from '@mapseekai/emap';

export async function cleanAndSimplify(map: Emap, source: string, target: string) {
  const transaction = map.beginTransaction();
  try {
    const cleaned = await map.ops.cleanLayer({ source, target });
    if (!cleaned.ok) {
      transaction.rollback();
      return cleaned;
    }
    const simplified = await map.ops.simplifyLayer({ source, target, percentage: 20 });
    if (!simplified.ok) {
      transaction.rollback();
      return simplified;
    }
    return await transaction.commit('Clean and simplify');
  } catch (error) {
    if (transaction.isOpen) transaction.rollback();
    throw error;
  }
}
```

- Operations return `OpResult`; check `ok` for domain failures and wrap calls in `try/catch` for thrown exceptions.
- `source` is the registered source ID; `target` is the data layer name or ID within that source.
- Native layers have a UUID in `map.getSource(sourceId)?.getLayers()[i]?.id`. Picks return that UUID in `FeatureRef.layer`. Use `name` for display. Look up a unique display name explicitly with `map.layers.resolve(sourceId, { name })`, including when the name looks like a UUID. UUIDs survive renames, reordering, and workspace snapshots.
- Commit or roll back an open transaction before undo/redo, clearing history, or replacing external input. External dataset replacement resets history, selection, and highlight state for that source.
- The default `expressionPolicy: 'disabled'` blocks JavaScript expression evaluation. Set `expressionPolicy: 'trusted'` only for reviewed, application-controlled expressions.

## Attribute-driven fill styling

Bake a classification into feature records and read it from a fill layer:

```ts
await map.ops.classifyFeatures({
  source: 'districts',
  target: 'districts',
  field: 'population',
  method: 'quantile',
  classes: 4,
  colors: ['#eff3ff', '#bdd7e7', '#6baed6', '#2171b5'],
});

map.addLayer({
  id: 'population-fill',
  type: 'fill',
  source: 'districts',
  styleSource: 'mapshaper',
});
```

`fill-color` also accepts validated style expression operators, cached per dataset attribute version.

## Worker offloading

Deploy the worker and vendor bundles to reachable URLs, then enable worker routing:

```ts
const map = await Emap.create({
  container: 'map',
  useWorker: 'auto',
  workerUrl: '/assets/emap-worker.js',
});
```

Published worker assets:

```text
@mapseekai/emap/dist/emap-worker.js
@mapseekai/emap/dist/mapshaper-vendor.js
@mapseekai/emap/dist/mapshaper-vendor.mjs
```

Before committing any worker result, the main thread verifies source identity along with geometry and attribute versions. For shared runtimes, pool quotas, and Tasklane configuration, see [worker runtime](docs/worker-runtime.md).

## Optional integrations

### Arrow and GeoParquet

```bash
pnpm add apache-arrow
pnpm add parquet-wasm # GeoParquet only
```

```ts
import { arrowFormatsPlugin, fromArrowTable, toArrowTable } from '@mapseekai/emap/arrow';

await map.ctx.use(arrowFormatsPlugin);
const optionalSource = new TopologySource('upload', { formats: map.formats });
```

`parquet-wasm` loads lazily on first GeoParquet use.

### GeoPackage

`@mapseekai/emap/geopackage` reads vector tables through NGA SQLite WASM (GP Binary / WKB) into TypedArrays, keeping all feature tables in one dataset with shared arcs across main-thread and Worker modes:

```ts
import { geoPackagePlugin } from '@mapseekai/emap/geopackage';

await map.ctx.use(
  geoPackagePlugin({
    workerUrl: '/assets/emap-geopackage-worker.js',
    wasmUrl: '/assets/sql-wasm.wasm',
  }),
);
const source = new TopologySource('gpkg', { formats: map.formats });
await source.setData({ filename: file.name, content: new Uint8Array(await file.arrayBuffer()) });
await map.addSource('gpkg', source);
```

See the [GeoPackage guide](https://mapseekai.github.io/mapseekai/emap/en/data/geopackage) for deployment assets, CRS, Z/M, and memory limits.

### Local GeoTIFF raster

The [`/geotiff` integration](https://mapseekai.github.io/mapseekai/emap/en/data/geotiff) reads north-up local GeoTIFF/BigTIFF windows in a Worker from file references. Files strictly above 2 GiB require valid internal or external pyramids.

Register `rasterPlugin()` and `geoTIFFPlugin()`, and deploy `emap-geotiff-worker.js`. High-depth samples auto-stretch to 8-bit display bytes while preserving original values; during navigation, ready tiles progressively replace clipped fallback coverage. See `geotiff-viewer` for RGB and single-band controls.

### DuckDB-Wasm

```bash
pnpm add @duckdb/duckdb-wasm apache-arrow
```

```ts
import { createDuckDbRuntimeFromJsDelivr, attributeFilter } from '@mapseekai/emap/duckdb';

const runtime = await createDuckDbRuntimeFromJsDelivr();
const result = await attributeFilter(
  source.getDataset()!,
  { sql: 'SELECT geometry, name FROM input WHERE active = true' },
  runtime,
);
```

`attributeFilter` accepts one validated `SELECT` statement. The DuckDB toolbox covers overlay, proximity, aggregate, join, geometry, transform, selection, and data management. Distance-based operations require a projected CRS and fail CRS validation on geographic coordinates.

### MapLibre services

```ts
import { mapLibrePlugin } from '@mapseekai/emap/maplibre';

const map = await Emap.create({
  container: 'map',
  plugins: [mapLibrePlugin],
  mapLibre: {
    services: [
      { id: 'basemap', name: 'Basemap', role: 'basemap', style: '/styles/basemap.json' },
    ],
    defaultBasemap: 'basemap',
  },
});
```

The integration manages source/layer registration, revision cancellation, failure rollback, and camera synchronization.

## Documentation

### Repository guides

- [Renderer backends and GPU pipeline](docs/renderer-backends.md)
- [Symbols, labels, and icons](docs/symbols-and-labels.md)
- [Worker runtime and budgets](docs/worker-runtime.md)
- [Native GPU raster rendering](docs/raster-gpu.md)
- [Engine release checklist](docs/release-checklist.md)
- [Runnable examples](packages/examples/examples)

### Hosted documentation (`emap-web`)

- [Installation](https://mapseekai.github.io/mapseekai/emap/en/getting-started/installation)
- [Quick start](https://mapseekai.github.io/mapseekai/emap/en/getting-started/quick-start)
- [Core concepts](https://mapseekai.github.io/mapseekai/emap/en/concepts/emap)
- [Architecture and source layout](https://mapseekai.github.io/mapseekai/emap/en/concepts/architecture)
- [Editing](https://mapseekai.github.io/mapseekai/emap/en/guides/editing)
- [Styling](https://mapseekai.github.io/mapseekai/emap/en/guides/styling)
- [Worker execution](https://mapseekai.github.io/mapseekai/emap/en/guides/worker)
- [DuckDB](https://mapseekai.github.io/mapseekai/emap/en/data/duckdb)
- [Compatibility](https://mapseekai.github.io/mapseekai/emap/en/reference/compatibility)
- [llms.txt](https://mapseekai.github.io/mapseekai/emap/llms.txt)

## Architecture

`Emap` is the root entry point. `src/` divides into six responsibility zones:

```text
src/
├── domain/          # GIS source, geometry, edit, and validation domain
├── engine/          # Map execution, interaction, rendering, workers, built-in providers
├── runtime/         # Native Cordis context, services, plugins, presets, AI capabilities
├── integrations/    # Mapshaper, MapLibre, Arrow, DuckDB, GeoPackage, GeoTIFF, luma/glyph PBF
├── ui/              # Controls, icons, CSS, theme
├── shared/          # Ambient declarations and cross-layer type boundaries
└── index.ts         # Explicit root public API
```

The runtime uses upstream `cordis@4.0.0-rc.15` directly: `map.ctx` is the native `Context`, services register through declaration merging and `ctx.provide()`, providers/features use native `inject`/`apply`/`effect`, and disposal is owned by `Fiber`. Plugin definitions use the upstream `Component` type.

Keep the fiber returned by `ctx.use()` before awaiting it. Awaiting a fiber waits for the component to settle and returns its class instance, if it has one. To reload a component, call `fiber.restart()` and then `await fiber`. Use `await settleContext(map.ctx)` when the operation also needs to wait for dependent components.

Runtime execution path:

```text
DOM pointer input
  → engine/core handlers
  → validated edit plan or engine/map operation
  → domain EditCommand / operation runner
  → source version checks, history, transaction, selection
  → render invalidation
  → RenderScheduler
  → layer renderer → CanvasPainter / LumaPainter
```

Zone responsibilities:

- `src/domain/source/` defines source contracts, layer creation rules, and the display-arc lifecycle.
- `src/domain/edit/commands/` owns edit planning and reversible patches. `src/domain/geo/` owns coordinate, projection, and measurement math.
- `src/engine/map/` binds Mapshaper operations to the concrete `TopologySource`, projection, and native edit commands.
- `src/engine/map/ops/` owns mapshaper-backed operation orchestration; `src/engine/core/handlers/` owns browser interaction; `src/engine/rendering/` owns rendering orchestration and painter contracts.
- `src/runtime/` owns Cordis composition only: service contracts, providers, feature plugins, presets, and AI capability registration.
- `src/integrations/mapshaper/adapter.ts` is the normal bridge to `mapshaper.internal.*`; MapLibre, Arrow, and DuckDB are explicit integration boundaries.
- Subpath exports (`/context`, `/services`, `/providers`, `/plugins`, `/presets`, `/ai`, `/maplibre`, `/arrow`, `/duckdb`, `/geopackage`) expose capabilities individually.

Unit tests are colocated (`foo.ts` + `foo.test.ts`, at most one per source file). Cross-module integration, browser, build, type-contract, docs, examples, and security suites live under `test/`. `test-layout:check` and `typecheck:contracts` enforce this layout.

## Development

Requirements: Node.js 22.18–24 and pnpm 11.15.1.

Select checks scoped to the change per [verification rules](AGENTS.md#verification). Release preparation requires the full [release checklist](docs/release-checklist.md).

The full test suite reads build output in `dist/`—run `pnpm run build` before `pnpm run test:run`. Source-only tests run directly with `pnpm exec vitest run <path>`.

```bash
pnpm install --frozen-lockfile
pnpm run format:check
pnpm run lint
pnpm run typecheck
pnpm run typecheck:contracts
pnpm run typecheck:examples
pnpm run test-layout:check
pnpm run architecture:check
pnpm run capabilities:check
pnpm run build
pnpm run test:run
pnpm run test:duckdb
pnpm run bundle:smoke
pnpm run examples:verify
pnpm run audit:prod
pnpm pack --dry-run
```

- **Lint & format:** Oxlint runs type-aware linting (`pnpm run lint`); Biome formats source and config files (`pnpm run format:check`).
- **TypeScript projects:** `pnpm run typecheck` checks browser source; use `typecheck:tests`, `typecheck:examples`, and `typecheck:tooling` for the remaining project references.
- **Examples:** `pnpm run examples:dev` and `pnpm run examples:build`.
- **API reference:** `pnpm run api:build` writes generated TypeDoc output to ignored `dist/api/`. Website prose, translations, themes, and deployment live in `emap-web`.
- **DuckDB tests:** `pnpm run test:duckdb` enables `DUCKDB_WASM_INTEGRATION=1` across `src/integrations/duckdb` and `test/integration/duckdb`.
- **Mapshaper ops:** Follow [code conventions](AGENTS.md#code-conventions) and verify history, selection, worker, and stale-operation behavior.

## Security

Report vulnerabilities via [SECURITY.md](SECURITY.md). Keep `expressionPolicy: 'disabled'` for untrusted configuration and enforce upload budgets matching application resources.

## License

[MPL-2.0](LICENSE)
