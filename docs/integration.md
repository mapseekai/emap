# Integrate Emap in a browser application

A parcel editor can keep a writable map and a reviewer’s map on the same data. Each map can have a different projection and style. A moved boundary is published once to every authorized reader. A headless export job can open that same project without creating a map.

Start with [displaying points and editing a pair of records](../README.md). The following notes cover loading real files, extending the SDK, saving a project and switching an existing application.

## Install and choose an entry

Install the versioned archive in your application, run your bundler in production mode and serve it over HTTPS or localhost. The package uses ESM, dynamic imports, typed arrays, structured cloning and Web Crypto for identifiers. Include `@mapseekai/emap/style.css` for maps and controls. Give each map a mounted container with a nonzero size. Choose a renderer explicitly when the host has GPU requirements. See [device support and fallback](renderer-backends.md).

| Entry under `@mapseekai/emap` | Use it for |
| --- | --- |
| `/runtime`, `/contracts` | Cordis components and scope composition, shared TypeScript contracts and module augmentation |
| `/presets/headless` | Source directory, topology, queries and file loading without a document or renderer |
| `/presets/viewer` | Display layers, camera, picking and navigation |
| `/presets/editor` | Selection, mutations and local undo in addition to the viewer |
| `/data`, `/display`, `/controls` | Detached file conversion, format extensions, display plugins and UI controls |
| `/analysis`, `/compute`, `/ai` | Optional operation catalog, compute providers and authorized agent calls |
| `/persistence`, `/collaboration` | Project snapshots and conditional saves, or a host-supplied replication transport |
| `/geotiff`, `/geopackage`, `/arrow`, `/duckdb`, `/maplibre` | Specific file, analytics and basemap adapters |

Start with the smallest preset for the host. Standard presets support in-memory queries and on-demand topology construction. Add workspace plugins explicitly for connections (`connectionPlugin`), raster datasets (`rasterPlugin`), index statistics and prebuilding (`indexPlugin`), or extra validation policies (`validationPlugin`). Import them from `@mapseekai/emap/presets/headless` and pass the selected plugins to `createWorkspace({ plugins })`. A map borrowing the workspace uses its installed services.

Use a preset subpath to constrain startup dependencies. The root exports the common factories. Import adapters on demand. Install the matching peers declared in the **installed** package manifest for the features you enable. These include `apache-arrow`, `parquet-wasm`, `@duckdb/duckdb-wasm` and `maplibre-gl`. A basic viewer does not require them. Serve each optional engine’s matching worker, extension and WASM files from a location your application permits. Check the actual network requests in a production build. See [worker ownership and assets](worker-runtime.md) and [raster sources](raster-gpu.md).

For ESM applications, install `apache-arrow@^17` before importing `/arrow`, using `/duckdb` or opening GeoArrow or GeoParquet data. Target ES2022 or later. Use the same ESM installation for the host, eMAP and any custom connection that accepts Arrow tables. Two copies can have identical versions and incompatible table constructors. If a Worker, a CommonJS module or a separate bundle has its own copy, serialize the table in the producing module and exchange IPC bytes. A valid stream includes a schema even when it has no rows.

Deploy the entire ESM output of your bundler. Copying only `emap.mjs` drops its relative chunks. In the classic script distribution load `dist/mapshaper-vendor.js` before `dist/emap.js`. ESM can load the topology implementation lazily. Keep all assets from one build together. In the repository, `pnpm run build` followed by `pnpm run package:verify --preview` builds a separate consumer against the packed library. The preview links run a tile, a GeoTIFF and a shared-line case.

## Own the runtime, borrow the data

A `Runtime` owns shared infrastructure. A `Workspace` owns data, revisions and workspace plugins. A map owns its own camera, layers, controls, tools, render device and event listeners. A factory creates missing parents and releases them with its child. For explicitly supplied parents, dispose all maps before the workspace and all workspaces before the runtime. Await `dispose()` even when a previous operation failed.

A map receives a caller-bound `WorkspaceView` through `map.workspace`. Keep the full workspace, connection drivers, raw Cordis context and plugin installation in trusted host code. Use `readOnly: true` on a borrowed review map and install authorization at workspace creation. Check `read`, `manage`, `edit`, `export` and `writeback` separately, including every source affected by shared geometry. Call `await workspace.invalidateAccess()` when host policy changes. Reacquire handles and replan outstanding operations. Do not grant access by hiding UI controls. See [input and trust boundaries](../SECURITY.md).

Use `services.has` and `services.get` for optional behavior and `services.require` for a required dependency. A dynamic plugin returns a handle. Wait for `handle.ready` before its first call. Await `handle.dispose()` to release its registrations. Previously obtained services can become unavailable during teardown.

## Deploy spatial analysis in a browser

For an analysis workspace, install the package's matching `@duckdb/duckdb-wasm` and Arrow peers. Choose **one** extension source. With individual files, serve the exact spatial binary for each bundle your host can select. With a repository, provide an absolute root URL. DuckDB appends the engine version, platform and extension filename, for example `v1.5.5/wasm_eh/spatial.duckdb_extension.wasm`. Pin the engine and extensions together.

```ts
import { createWorkspace } from '@mapseekai/emap/presets/headless';
import { analysisPreset } from '@mapseekai/emap/analysis';
import { createDuckDbRuntimeFromJsDelivr, duckDbPlugin } from '@mapseekai/emap/duckdb';

export async function runAnalysis(
  mode: 'files' | 'repository',
  run: (workspace: Awaited<ReturnType<typeof createWorkspace>>) => Promise<void>,
) {
  const workspace = await createWorkspace({
    preset: analysisPreset,
    limits: { maxInputBytes: 64 * 1024 ** 2, maxMemoryBytes: 512 * 1024 ** 2 },
  });
  try {
    const extension = mode === 'files'
      ? { spatialExtensionUrls: {
          eh: '/assets/spatial-eh.wasm',
          mvp: '/assets/spatial-mvp.wasm',
          coi: '/assets/spatial-coi.wasm',
        } }
      : { customExtensionRepository: new URL('/extensions', location.origin).href };
    const lease = workspace.use(duckDbPlugin({
      create: () => createDuckDbRuntimeFromJsDelivr(extension),
    }));
    try {
      await lease.ready;
      await run(workspace);
    } finally {
      await lease.dispose();
    }
  } finally {
    await workspace.dispose();
  }
}
```

Plugin readiness registers services. The first DuckDB operation starts the Worker and loads the engine. The factory still uses jsDelivr for engine assets by default. A host that mirrors them can pass a `duckdb` module with `getJsDelivrBundles()` returning its absolute Worker and WASM URLs. Supply trusted, versioned assets. Serve WASM as `application/wasm`. Check CORS and your site's policy for Worker creation from Blob URLs, script imports, WASM execution and connections to the selected origins. Individual files also require the Worker to read a temporary Blob URL. The loader revokes it after each attempt. Never use user-supplied extension code.

A failed download or load rejects `ensureSpatial()`. Inspect the HTTP status, selected platform, binary version and policy errors. After fixing the cause, retry initialization on the live runtime. Concurrent attempts share one load. If the Worker has exited, dispose the plugin and install a fresh one. A supplied `runtime` remains caller-owned unless you set `owned: true`. Replan failed operations against the latest source revisions and check publication before replaying a write.

### Capacity and acceptance

- The workspace defaults to 2 GiB of raw input per import and 512 MiB of accounted memory. Allow for working copies, shared data, history, indexes, messages and geometry. A small compressed input can still exceed a decoder or memory limit. Reduce the batch or close unused consumers before retrying.
- The [GPU mesh budget](renderer-backends.md#bound-geometry-reuse) defaults to 128 MiB per map. Budget extra room for the visible set during recovery. Track actual browser and device usage separately, including WASM heaps, textures and driver allocations. [Worker limits](worker-runtime.md) also affect concurrent jobs.
- Verify the installed archive in an isolated host under the deployment policy. Test both asset layouts, a missing asset and retry, a spatial result after unloading the provider, and cleanup. A successful run on one platform leaves other bundle variants and browsers unverified. For GPU recovery, compare the first submitted frame and picks against the same view before loss, then check the settled frame separately. Keep the [release browser matrix](release-checklist.md#required-gates) as a separate gate.

## Check an import before committing

Use `addSource` for a known input. Use preflight to show the affected sources and projected storage CRS, or to ask the operator for a missing CRS. A request or plan ID belongs to the initiating caller. A stale plan must be recreated from the current directory. A canceled plan leaves the directory unchanged.

```ts
import { parseCRS, type SourceService } from '@mapseekai/emap';

export async function loadLots(
  sources: SourceService,
  file: File,
  askCrs: (questions: readonly string[]) => Promise<string | undefined>,
  approve: (owners: readonly string[], warnings: readonly string[]) => Promise<boolean>,
) {
  let check = await sources.preflightSource({
    entry: { id: 'lots', type: 'vector', format: 'geojson', data: file, target: 'auto' },
  });
  while (check.status === 'needs-input') {
    const { requestId, questions } = check;
    try {
      const answer = await askCrs(questions);
      if (!answer) return false;
      check = await sources.resumeSource(requestId, { sourceCrs: parseCRS(answer) });
    } finally {
      sources.cancelPlan(requestId);
    }
  }
  if (check.status === 'rejected') throw new Error(check.code);
  const { plan } = check;
  try {
    const warnings = plan.items
      .filter(item => item.transform)
      .map(item => `Reprojecting ${item.id} may round its coordinates.`);
    if (!await approve(plan.items.flatMap(item => item.affected), warnings)) return false;
    await sources.confirmSource(plan);
    return true;
  } finally {
    sources.cancelPlan(plan.planId);
  }
}
```

Each plan item uses `transform` to signal the risk of rounding during reprojection into `finalCrs`. If exact source coordinates matter, cancel the plan and request a new one with `preserveCrs: true`. A false flag says only that this import skips reprojection. It makes no claim about the accuracy of the input.

Choose `target: 'auto'` to use the default data group for the working CRS, `target: 'new'` to keep a separate copy or `target: { source: 'parcels' }` to join a particular source’s group. Send related entries together to `addSources` for one atomic publication. A group of shapefile components belongs in one entry. A raster source is read-only. Use `preflightRemoveSource` to examine display references and `confirmRemoveSource` with explicit `detachLayers` before removing a bound source.

A source may contain several data layers. Choose the data layer by its ID from `source.getLayers()` and set the display layer’s `'source-layer'` accordingly. Keep `{ sourceId, dataLayerId, featureId }` for an individual feature. A row index can change on sort. Use `features.snapshot(ref)` as an edit precondition, or compare `sources.getVersion(id)` with `sources.isCurrent(version)` after asynchronous work. Reacquire references on replacement, restore or removal.

Use a unique `options.idField` to match features across imports. Otherwise, GeoJSON uses each feature’s `id` and GeoPackage uses a declared single-column primary key. Safe integer IDs and string IDs remain distinct. Rows without a key get local IDs that survive edits and workspace snapshots. Reading an external file without keys again assigns fresh IDs, even if the file still has the same number of rows. Read the new page before applying edits.

For a map that combines external imagery, database results and a basemap, follow the [provider integration guide](provider-integrations.md). It lists which components a host can reuse and where a provider needs an adapter.

## Coordinate and file support

Set the working CRS at workspace creation when combining data from different projections. `parseCRS` validates definitions. `createCRSService()` owns a local alias catalog. Reusing a label does not establish equivalence. Coordinates use XY order. Inputs requiring storage of additional Z or M ordinates need conversion upstream. Simplification thresholds are separate from elevation.

| Definition | Parse and retain in native snapshots | Definition conversion | Coordinate transformation |
| --- | --- | --- | --- |
| EPSG | Canonical identifier | Same type, plus EPSG:4326 to the canonical WGS 84 PROJJSON | Built-in 4326/3857 and entries available in the bundled table |
| WKT1 | Text | Same type | Supported WKT definitions through mproj |
| WKT2 | Text | Same type | Supported WKT2 definitions through mproj |
| ESRI WKT | Text with explicit `esri-wkt` kind | Same type | Supported WKT definitions through mproj |
| PROJ.4 | Text | Same type | Supported projection parameters through mproj |
| PROJJSON | Structured definition | Same type, plus the canonical WGS 84 object back to 4326 | Supported PROJJSON definitions through mproj |
| Unknown | Explicit `{ type: 'unknown', coordinateSystem: null }` | Unavailable | Declare the actual CRS before transforming |

A conversion that cannot preserve a definition raises `LOSSY_CONVERSION`. A missing projection or unsupported axis convention can reject an operation during planning or execution. Keep the original. `sources.declareCRS` corrects a storage declaration, `geometry.reproject` creates transformed geometry and `map.setDisplayCRS` controls the display.

Use `readVector` and `writeVector` from `/data` for detached exchange. Use `format: 'native'` with the resulting dataset to load an independent copy. GeoJSON, TopoJSON, shapefile ZIP, delimited tables, FlatGeobuf, Arrow IPC, GeoParquet and MSX each have different capabilities for field types, projection definitions and IDs. Check the output against the intended destination. GeoPackage import uses SQLite WASM. GeoTIFF and COG are display and read paths. `sources.exportSource` returns one binary result and may require a layer ID. Use `writeVector` or `persistence.exportCopy` when the result contains multiple files.

Stable IDs travel separately from business attributes. TopoJSON and MSX declare the generated column, and Arrow IPC and GeoParquet mark the field in schema metadata. DBF and FlatGeobuf use a versioned value containing the column name and ID. An external file that exactly reproduces this convention can be read as carrying exchange IDs. Multiple valid candidates keep their columns. Set `idField` to choose a specific identity column when importing third-party data.

## Extend a workspace or map

Register a decoder on the workspace that owns the data. The validator sees the file group before decoding. The plugin must honor cancellation and enforce its format’s own expansion limits. The host checks source budgets and isolates returned data. The following decoder accepts one UTF-8 survey row with two decimal degrees.

```ts
import { vectorFormatPlugin, readVector } from '@mapseekai/emap/data';
import type { Workspace } from '@mapseekai/emap';

export async function installSurvey(workspace: Workspace) {
  const handle = workspace.use(vectorFormatPlugin({
    name: 'survey',
    extensions: ['sxy'],
    validate(files) {
      if (files.length !== 1 || files[0].size > 128) throw new Error('Expected a survey row');
    },
    async read(files, signal) {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await files[0].arrayBuffer());
      const parts = text.trim().split(/\s+/u);
      const [x, y] = parts.map(Number);
      if (parts.length !== 2 || !Number.isFinite(x) || !Number.isFinite(y)
          || Math.abs(x) > 180 || Math.abs(y) > 90) throw new RangeError('Invalid longitude or latitude');
      return readVector({
        type: 'Feature', id: 1, properties: {},
        geometry: { type: 'Point', coordinates: [x, y] },
      }, { id: 'survey', crs: 4326, signal });
    },
  }));
  await handle.ready;
  return handle;
}
```

Now load a `.sxy` file with `workspace.addSource('survey', { type: 'vector', data: file })`. The registration is local to that workspace. An optional `write(dataset, signal)` receives detached data for the authorized source and returns named byte arrays. Unloading cancels pending codec calls. Data already published remains usable.

For a typed map service, augment the public contracts module. Cordis owns the component and its cleanup. The following service measures the elapsed life of one installation.

```ts
import type { MapInstance } from '@mapseekai/emap';
import { defineComponent, publish } from '@mapseekai/emap/runtime';

declare module '@mapseekai/emap/contracts' {
  interface EmapServices {
    'app.elapsed': { milliseconds(): number };
  }
}

const elapsed = defineComponent({
  name: 'app.elapsed',
  provides: ['app.elapsed'],
  apply(ctx) {
    const start = performance.now();
    publish(ctx, 'app.elapsed', { milliseconds: () => performance.now() - start });
  },
});

export async function measureInstallation(map: MapInstance) {
  const handle = map.use(elapsed);
  try {
    await handle.ready;
    return map.services.require('app.elapsed').milliseconds();
  } finally {
    await handle.dispose();
  }
}
```

Use `ctx.effect` for subscriptions, timeouts and other owned resources. For a configured component pass `[component, config]`. Use `composePresets`, `replacePlugin` and `removePlugin` with actual component identities. Install prerequisites in their owning scope before creating borrowers. A map cannot silently add workspace plugins to a shared workspace.

## Edit and save

Use `workspace.mutation.transaction` to stage related edits on private data. A successful change publishes one commit. Inspect `outcome.changed` before reading the receipt. Preview and cancel are map-local. Editing a shared boundary can change several sources at once. All owners must be authorized, including hidden ones. Prefer a separate copy or an explicit local move when the neighboring shape must remain fixed.

Submit related `vertex.insert` and `vertex.delete` changes together in one `workspace.mutation.apply` call. Each target uses the original arc's forward offset, including features that traverse the arc in reverse. An insertion places the coordinate after its anchor. Deletions keep both endpoints. The batch rejects repeated insertions or deletions at the same offset and moves of deleted vertices. After a topology change, obtain fresh addresses before staging more edits. Reusing an old address in a separate `tx.stage` call fails.

Calling `tx.rollback()` during a pending edit authorization or dataset lookup ends the transaction and releases its source leases. A resolver can use the supplied abort signal to stop its work. Late results cannot publish. Store the receipt with your application's audit data and discard the closed handle.

The editor preset installs local history. To omit it use `removePlugin(editorPreset, historyPlugin, 'workspace')` with `historyPlugin` from `/presets/editor`. A collaborative workspace requires a single undo coordinator. The optional collaboration module accepts a host transport for supported changes with matching baselines and sequence checks. It does not provide a network service or durable history. Check the [operation and agent examples](operation-tools.md) for analysis and approval of writes.

A field rename takes a mapping of original names to final names. A swap preserves each column’s position and updates sparse records once. A later change to the same feature in a transaction reads the earlier change. Repeated IDs inside one selection are invalid.

```ts
import type { SourceLayerRef, Workspace } from '@mapseekai/emap';

export function renameCodes(workspace: Workspace, target: SourceLayerRef) {
  return workspace.mutation.apply({
    base: [workspace.mutation.snapshot(target)],
    changes: [{ type: 'field.rename', target, fields: { code: 'site_id', old_code: 'code' } }],
  });
}
```

Install `validationPlugin` when creating the workspace. Only workspace owners register validation policies. Each synchronous check sees detached rows for the affected layers before and after the proposal. This example rejects a new negative passenger count. The host calls the returned function to unregister the policy. For a standalone geometry check, use `workspace.validators.checkGeometry(layer)`. Intersection coordinates and tolerance use the storage CRS.

```ts
import type { Workspace } from '@mapseekai/emap';

export function validateCounts(workspace: Workspace) {
  return workspace.validators.register({
    name: 'station.passengers',
    run({ after }) {
      for (const layer of after) {
        if (layer.sourceId !== 'stations') continue;
        for (const row of layer.rows) {
          const count = row.properties?.passengers;
          if (typeof count === 'number' && count < 0) {
            return { ok: false, issues: [{
              severity: 'error', message: 'Passenger count must be nonnegative', feature: row.feature,
            }] };
          }
        }
      }
      return { ok: true, issues: [] };
    },
  });
}
```

A pick from `map.editing.nearestVertex` includes the display CRS. Switching display CRS cancels a pending drag or sketch. Pick the vertex again before starting another drag. The programmatic rotation and scale operations take an explicit anchor in storage coordinates. Positive rotation angles run clockwise in degrees.

### Known performance limits when releasing a vertex

Earlier tests compared the refactored engine with the previous implementation under matching conditions on one machine. Each backend had six paired long drags (200 moves each) and 24 short drags per build. Results can vary across devices, browsers and workloads.

- **Canvas2D** took longer to handle mouse release after a long drag. Median synchronous processing time rose from 0.740 to 1.545 ms. The median delay from release to the second `requestAnimationFrame` callback rose from 23.835 to 29.290 ms. That callback measures browser scheduling and cannot confirm when the display finished presenting the frame.
- **WebGPU** showed more variation in long-drag release times. The 95th percentile for synchronous release processing rose from 1.625 to 4.500 ms. Across consecutive short drags, median release processing time increased slightly, from 1.100 to 1.115 ms.

## Save and restore

Project recovery requires both a manifest and its referenced assets. Install `archivePlugin` and `snapshotPlugin` on the workspace. Install `mapSnapshotPlugin` separately on each map. Capture the workspace once and each map separately while host edits and navigation are paused. Restore data before restoring views.

An asset store must roll back writes from the current capture if publication fails, including an abort or loss of access while its asynchronous commit is in flight. Keep older snapshots readable. A field’s default value uses the same tagged representation as a row value, including dates, byte arrays, 64-bit integers and sparse lists. Pass the complete manifest through JSON and the snapshot service to restore those types.

```ts
import { createWorkspace, createEditor, editorPreset, type MapInstance, type WorkspaceSnapshot, type MapSnapshot } from '@mapseekai/emap';
import {
  archivePlugin, snapshotPlugin, mapSnapshotPlugin, persistencePlugin, type AssetStore,
} from '@mapseekai/emap/persistence';

export async function openProject(assets: AssetStore) {
  return createWorkspace({
    preset: editorPreset, assets,
    plugins: [archivePlugin, snapshotPlugin, persistencePlugin],
  });
}

export async function saveView(map: MapInstance) {
  return map.snapshot.capture();
}

export async function reopen(
  assets: AssetStore,
  container: HTMLElement,
  data: WorkspaceSnapshot,
  view: MapSnapshot,
) {
  const workspace = await openProject(assets);
  try {
    await workspace.snapshot.restore(data);
    const map = await createEditor({ container, workspace, plugins: [mapSnapshotPlugin] });
    try {
      await map.snapshot.restore(view);
      return { workspace, map };
    } catch (error) {
      await map.dispose();
      throw error;
    }
  } catch (error) {
    await workspace.dispose();
    throw error;
  }
}
```

Use `await workspace.snapshot.capture()` for the `data` argument. Keep the same asset namespace on reopen. `MemoryAssetStore` survives only while the object lives. Supply a durable `AssetStore` with transactional writes and keep the last valid manifest until all new assets are committed. Keep credentials in the host. Re-register drivers and refresh linked sources before relying on live external data. A disconnected link may be unavailable while a fully cached source remains readable.

| Action | Effect |
| --- | --- |
| `persistence.exportCopy(id)` | Encode an independent copy without changing the current save target |
| `persistence.saveAs(id, { connectionId, resourceId, format })` | Create a new external target. Supply `externalRevision` to replace a specific version |
| `persistence.save(id)` | Stage and conditionally commit the current target using the driver’s revision |
| `persistence.refresh(id)` | Reopen a clean, complete source. Resolve local writes and shared ownership first |
| `persistence.reconcile(id)` | Check an uncertain write by request ID before deciding whether to retry |

`save` and `saveAs` support one GeoJSON layer per resource (`geojson` or `json`). A save uses the bound file’s format and original CRS. For imported vectors and tables, `persistence.status(id).origin` records the original file names or resource references, detected format and intake time. A successful `saveAs` changes the target and preserves this provenance. To switch from a different format, call `saveAs` with a new GeoJSON target. The new file uses the dataset’s storage CRS and becomes the next save target. Use `exportCopy` for CSV or a registered encoder. A custom writer can produce an independent file, but its registration provides no round-trip guarantee.

Both save paths reject a conversion with `LOSSY_CONVERSION` before the driver stages any bytes. This includes spatial layers with no remaining geometry, dates, missing values and field definitions that GeoJSON cannot reconstruct. If you changed the column used as `idField`, save as a new GeoJSON file to carry the current IDs in `Feature.id` and keep the edited column as an attribute.

A write-capable connection implements `prepare` with an atomic compare-and-swap, commit receipt and rollback, plus `inspect` for recovery. Keep the receipt and monitor `persistence.status(id)`. Preserve local edits on a conflict. If `unresolvedRequest` is set, reconcile before resubmitting. A failure to close the previous connection after a successful rebind or refresh triggers a workspace `error` event. The new binding remains active.

If the driver loses the reply after starting a commit, the operation can return `COMMIT_FAILED` even if the user also cancelled it. Keep the request ID and call `persistence.reconcile(id)` to determine whether the driver accepted the write. Blind retries can overwrite an already committed file. While a request is unresolved, the workspace blocks source removal, undo of its creation and snapshot capture. Keep the workspace open. Reinstalling the persistence plugin on that workspace retains the request. A driver should reject an inconclusive lookup and return `undefined` only when it knows the write is absent. A receipt that contradicts an earlier confirmed revision leaves the request unresolved.

The first successful `saveAs` on an in-memory source establishes an undo boundary at its creation. Undo can still reverse subsequent edits and unrelated changes. It cannot remove the bound source by replaying its original creation. After undoing an edit, check `persistence.status(id).pending` before closing the project. Undo leaves the external file unchanged.

## Migrate and roll back a release

This is a breaking API change. The three scopes keep one owner for resources, data and edits. The trade-off is that applications now explicitly compose optional capabilities and retain stable data references across asynchronous work.

| Previous integration | Current integration |
| --- | --- |
| A global provider bag, deep imports or a plugin lookup by name | Public package subpaths, injected components and typed services |
| A mutable topology object attached to each map | Source directory in one workspace and a separate display layer per view |
| Concatenated IDs or row offsets | Source, native layer and stable feature IDs |
| Commands on `map.ops` | Explicit mutations or installed operations with an output policy |
| A single map archive | Workspace data and assets plus one view snapshot per map |
| Synchronous removal while work is outstanding | Cancel tasks, release maps and await owner disposal |

Before switching, keep the previous application bundle, lockfile, package, workers and an untouched copy of every project and external revision. Test import on a copy and verify layer names, feature IDs, CRS, geometry, attributes and selection. An MSX file can provide exchange data. It does not preserve the new workspace’s authorization, history or external write state. Rebuild host-specific UI from the current public services.

For rollback, stop new writes. Finish or reconcile pending saves, cancel jobs and dispose views and their owners. Restore the entire prior application and its matching assets. Open the retained prior project and compare it with the recorded baseline. Preserve newer data separately and review changes against the current external revision before resuming writes. The older application cannot read a new workspace manifest. See the [release checklist](release-checklist.md).
