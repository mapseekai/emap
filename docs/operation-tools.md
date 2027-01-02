# Run a workspace operation from an agent

A desktop host can ask which site identifiers fall inside a rectangle, show the count to a model, and keep the actual identifiers in a local selection panel. The optional `@mapseekai/emap/ai` entry takes the same caller-bound operation service as the UI and SDK. The host chooses the transport and controls write approval.

```ts
import { createWorkspace, CRSDefinitions } from '@mapseekai/emap';
import { analysisPreset } from '@mapseekai/emap/analysis';
import { describeAgentTools, invokeAgentTool } from '@mapseekai/emap/ai';

const workspace = await createWorkspace({ preset: analysisPreset, crs: 'EPSG:3857' });
try {
  await workspace.addSource('sites', {
    type: 'vector',
    crs: CRSDefinitions.WebMercator,
    data: {
      type: 'Feature',
      id: 9,
      geometry: { type: 'Point', coordinates: [3, 4] },
      properties: { name: 'Station' },
    },
  });
  const operations = workspace.services.require('operations');
  const tools = describeAgentTools(operations);
  const descriptor = tools.find((tool) => tool.name === 'features.range')!;
  const layer = {
    sourceId: 'sites',
    dataLayerId: workspace.getSource('sites')!.getLayers()[0]!.id,
  };
  const { runId, content, value } = await invokeAgentTool(operations, {
    id: descriptor.name,
    version: descriptor.version,
    input: { layer, bounds: [0, 0, 5, 5] },
  });
  console.log(runId, content); // Counts safe to send to a model.
  console.log(value); // Local result [9].
} finally {
  await workspace.dispose();
}
```

Discovery reads the active scope each time. Pin the discovered ID and version when submitting JSON. A removed provider or unavailable version fails before the algorithm runs. The JSON parser rejects accessors, cycles, sparse arrays, non-finite numbers, binary views and executable values. The operation checks layer access, CRS, field names, geometry and output policy during planning.

The default agent policy accepts only read effects with zero planned writes and a return or preview output. For a mutation, pass a trusted `authorize(plan, request, signal)` callback in the third argument to `invokeAgentTool`. Review the resolved write targets and output before approving. Workspace permissions, expiry, cancellation and commit checks apply to the same task. Only send `content` to a model. The host owns `value`, which can contain private records and full geometry.

| Caller | Entry | Result |
| --- | --- | --- |
| Typed SDK | `operations.run('features.range', input)` | Feature IDs |
| UI | `operations.submit(request)` | Task with state, cancellation and result |
| CLI | `operations.execute(parseAgentRequest(JSON.parse(text)))` | Local result |
| Agent | `invokeAgentTool(operations, request, hostOptions)` | Run ID, bounded summary and local result |

The 110 original methods are classified in [the migration inventory](migration.md). It records the original signatures, effects and undo flags alongside the replacement entry points. Installed operations provide live titles, versions, input schemas and execution plans. Run `node scripts/check-capabilities.mjs` to check the inventory, permissions, cancellation and four dispatch paths.

## Update a frozen selection or export a copy

For a partial geometry edit, capture the feature references and snapshot together. A shift applies to the selected features in storage coordinates. The layer keeps its row order, IDs, field definitions and attributes. With the history plugin installed, undo and redo cover the whole edit. Call `shiftFirstSite` with the analysis workspace from the first example before disposing it.

```ts
import type { Workspace } from '@mapseekai/emap';

export async function shiftFirstSite(workspace: Workspace) {
  const layer = workspace.getSource('sites')?.getLayers()[0];
  if (!layer) throw new Error('Load the sites layer first');
  const target = { sourceId: 'sites', dataLayerId: layer.id };
  const snapshot = workspace.features.snapshot(target);
  const { items } = workspace.features.page(target, { snapshot, limit: 1 });
  if (!items.length) throw new Error('Choose a nonempty layer');
  const input = { type: 'features' as const, refs: items.map(item => item.feature), snapshot };
  const request = {
    id: 'geometry.affine',
    input: { input, options: { shift: [10, 0] } },
    output: { mode: 'update' as const, target },
  };
  const plan = await workspace.operations.plan(request);
  if (plan.output.mode !== 'update') throw new Error('Expected an in-place edit');
  return workspace.operations.execute(request);
}
```

`update` accepts `geometry.affine` and `geometry.simplify` with a nonempty frozen selection on the target layer. The operation requires matching storage CRS and edit access to every owner of the target dataset. Transforms that split, combine or generate features need a different output policy. Capture a fresh selection after each edit, including undo and redo.

To export a single result layer as GeoJSON, set `output` to `{ mode: 'export', resource: 'files/result' }`. The first slash separates the registered connection ID from the resource ID. The driver must implement `prepare` and `inspect` and enforce create-only writes when the target has no external revision. A successful call returns a save receipt. The input keeps its binding, dirty state and history. Use a workspace input so the writer can record its snapshot.

The plan includes the source revisions, a physical destination key, the connection generation and the read and export effects. The writer stages files privately. Cancellation, stale data, a changed session or denied authorization before commit triggers rollback. If the driver loses the commit reply, the engine checks the request ID with the driver. For an unresolved outcome, use the request ID in the error details to inspect the write before retrying.

## Contribute an operation from a plugin package

A field application can expose a read-only count through the same registry as the built-in tools. Augment `OperationMap` in the public contracts module and export the plugin from the package that owns the declaration. The host checks the declared sources before execution. The implementation reads through the authorized workspace and checks the task’s cancellation signal.

```ts
import type { Workspace } from '@mapseekai/emap';
import { createOperationsPlugin } from '@mapseekai/emap/analysis';

declare module '@mapseekai/emap/contracts' {
  interface OperationMap {
    'app.count': { input: { source: string }, output: { count: number } };
  }
}

export function countPlugin(workspace: Workspace) {
  return createOperationsPlugin({
    id: 'app.count', version: 1, title: 'Count records across layers',
    schema: {
      type: 'object', required: ['source'],
      properties: { source: { type: 'string', minLength: 1 } },
    },
    validate(value) {
      if (!value || typeof value !== 'object' || !('source' in value)
          || typeof value.source !== 'string' || !value.source.trim()) {
        throw new TypeError('Provide a source ID');
      }
      return { source: value.source };
    },
    plan({ source }) {
      return { sourceIds: [source], reads: ['counts:' + source] };
    },
    run({ source }, signal) {
      signal.throwIfAborted();
      const stations = workspace.getSource(source);
      if (!stations) throw new Error('Source unavailable');
      const count = stations.getLayers().reduce((sum, layer) => sum + layer.featureCount, 0);
      return { count };
    },
  });
}

export async function countStations(workspace: Workspace) {
  const handle = workspace.use(countPlugin(workspace));
  try {
    await handle.ready;
    return await workspace.operations.run('app.count', { source: 'stations' });
  } finally {
    await handle.dispose();
  }
}
```

Use a workspace with the analysis preset and a loaded `stations` source. Install once for a long-lived panel and dispose the handle on unmount. For an optional tool, test `workspace.services.get('operations')?.get('app.count')` before offering the action. A TypeScript declaration by itself does not install the implementation. Treat plugin code as trusted. An operation that changes data should declare its write resources and use the execution object’s `commit` callback to publish its mutation. If a cancelled operation can produce an owned resource, supply `release` to reclaim it.

## Measure coverage with a DuckDB session

A service planner can select sites by score, buffer the selected points, dissolve overlapping buffers, intersect the coverage with administrative boundaries and measure the area served in each district. The optional `@mapseekai/emap/duckdb` provider runs the five stages in one query. The workspace publishes the final layer once.

Use a single point per site and a numeric `score` field. Districts must be polygons. Both inputs use the same projected CRS. The 1,200-unit radius below is in projected metres.

```ts
import { createWorkspace, CRSDefinitions } from '@mapseekai/emap';
import { analysisPreset } from '@mapseekai/emap/analysis';
import { duckDbPlugin } from '@mapseekai/emap/duckdb';

const workspace = await createWorkspace({ preset: analysisPreset, crs: 'EPSG:3857' });
const sites = { type: 'Feature', properties: { score: 8 },
  geometry: { type: 'Point', coordinates: [1000, 1000] } } as const;
const districts = { type: 'Feature', properties: { name: 'North' },
  geometry: { type: 'Polygon', coordinates: [
    [[0, 0], [0, 3000], [3000, 3000], [3000, 0], [0, 0]],
  ] } } as const;
try {
  const provider = workspace.use(duckDbPlugin());
  await provider.ready;
  for (const [id, data] of [['sites', sites], ['districts', districts]] as const) {
    await workspace.addSource(id, { type: 'vector', data, crs: CRSDefinitions.WebMercator });
  }
  const ref = (sourceId: string) => ({
    sourceId,
    dataLayerId: workspace.getSource(sourceId)!.getLayers()[0]!.id,
  });
  const operations = workspace.services.require('operations');
  const task = operations.submit({
    id: 'analysis.buffer-summary',
    version: 1,
    input: {
      layer: ref('sites'), mask: ref('districts'), field: 'score',
      minimum: 5, distance: 1200, backend: 'duckdb',
    },
  });
  console.log(await task.result);
} finally {
  await workspace.dispose();
}
```

The plugin initializes Wasm on demand and closes its runtime on disposal. Pass `duckDbPlugin({ runtime })` to borrow a runtime and close it yourself. For detached datasets, `runDuckDbAnalysis(runtime, input, options)` returns a native dataset and transfer and timing metrics.

### Reproduce the comparison

From the repository root with the test dependencies installed, run the following command.

```sh
EMAP_COMPUTE_TRIALS=7 EMAP_COMPUTE_ROWS=1024 DUCKDB_WASM_INTEGRATION=1 node_modules/.bin/vitest run --reporter=verbose test/integration/compute/spatial.test.ts
```

The test uses the checked-in point and polygon examples and a deterministic grid of 1,024 sites against eight rectangles. It checks clipped geometry equality with `ST_Equals` during warm-up and checks output IDs, row count and area to six decimals on every trial. Seven pairs alternate the execution order.

| Workload | Five tools, median | One session, median | Reduction |
| --- | ---: | ---: | ---: |
| Example files | 9.734 ms | 3.061 ms | 68.55% |
| Grid | 69.165 ms | 45.747 ms | 33.86% |

These local Node measurements include staging, execution, result conversion and cleanup. Wasm startup, Spatial installation, fixture loading, reprojection and the independent geometry check happen before timing. On the grid, input IPC bytes fell from 526,824 to 26,288 and result IPC bytes from 494,064 to 496. Per-tool connections fell from five to one. Separate calls made their first intermediate result available at 3.197 ms. The session returned its first complete result at 44.986 ms. The two paths shared a process and had similar sampled RSS peaks near 617 MB. These timings cover the analysis pipeline. Browser rendering, startup and deployment costs require separate measurements.
