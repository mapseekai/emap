# Deploy and share browser workers

Create a worker runtime when multiple decoders or analysis workspaces need a common queue and memory budget. Keep the runtime in the host and pass it to each consumer that shares these limits. Each workspace owns its data and each map owns its renderer.

## Deploy matching assets

Copy the files for each workload from the installed package's `dist/` directory. Serve each row together from one directory. Use the same package build for the host, worker scripts and their companion assets. When you deploy a new build, update the URLs together.

| Workload | Browser assets | Public entry |
| --- | --- | --- |
| Geometry operations | `emap-worker.js` and its sibling `mapshaper-vendor.js` | `@mapseekai/emap/analysis` |
| Resident dataset | `emap-worker.js` and its sibling `mapshaper-vendor.js` | `@mapseekai/emap/compute` |
| Script-tag MapLibre basemap | Keep `maplibre-gl-worker.mjs` and `maplibre-gl-shared.mjs` beside `emap.js`. Serve both modules as JavaScript. | [MapLibre](provider-integrations.md#maplibre) |
| GeoTIFF file decoding | `emap-geotiff-worker.js` | `@mapseekai/emap/geotiff` or the [raster display plugin](raster-gpu.md) |
| GeoPackage vector import | `emap-geopackage-worker.js`, `mapshaper-vendor.js` and `sql-wasm.wasm` | `@mapseekai/emap/geopackage` |

The runtime uses classic workers and resolves default asset URLs relative to the installed module. If a bundler relocates the modules, configure `urls` explicitly. The ESM vendor file and the classic worker dependency have different formats. Copy the `.js` file for worker imports. Keep the main JavaScript bundle and its generated module chunks together as well.

## Run geometry operations in a worker

Use `replacePlugin` to configure the analysis preset before you create a workspace. Pass a GeoJSON file of lines. The example requests 50% vertex retention, preserves small shapes and exports the new source. The [headless example](../README.md#analyze-lines-without-a-map) runs simplification in the host.

```ts
import { createWorkspace, replacePlugin } from '@mapseekai/emap';
import {
	analysisPlugin, analysisPreset, createAnalysisPlugin, createEmapWorkerRuntime,
} from '@mapseekai/emap/analysis';

export async function simplifyInWorker(file: File, signal?: AbortSignal) {
	const workers = createEmapWorkerRuntime({
		urls: { mapshaper: '/assets/emap-worker.js' },
		sizes: { mapshaper: 1 },
	});
	try {
		const preset = replacePlugin(analysisPreset, analysisPlugin,
			createAnalysisPlugin({ workerRuntime: workers }));
		const workspace = await createWorkspace({ preset });
		try {
			await workspace.addSource('roads', { type: 'vector', format: 'geojson', data: file });
			const layer = workspace.getSource('roads')!.getLayers()[0];
			if (layer?.geometry_type !== 'polyline') throw new Error('Expected line data');
			const result = await workspace.operations.run('geometry.simplify', {
				input: { type: 'layer', ref: { sourceId: 'roads', dataLayerId: layer.id } },
				options: { percentage: 50, keepShapes: true },
			}, { signal });
			return await workspace.sources.exportSource(result.layer.sourceId);
		} finally {
			await workspace.dispose();
		}
	} finally {
		await workers.dispose();
	}
}
```

The analysis plugin dispatches eligible geometry work through the `mapshaper` pool when you pass `workerRuntime`. Reprojection stays on the host. Await `workspace.operations.plan(request)` to inspect `location`, estimated bytes and outputs. Pass the signal to each operation you want to cancel. You can also call `task.cancel()` on the handle returned by `workspace.operations.submit(request)`. Await `task.result` to observe the outcome.

## Query an owned worker snapshot

Keep one dataset in a worker when many requests need only a few fields. Configure `residentVectorBytes` for each worker that can hold a snapshot. Its default is zero. The runtime also enforces its total `limits.budgets.residentBytes`. Leave enough memory for the encoded input, the retained dataset and in-flight results.

```ts
import type { SnapshotRef } from '@mapseekai/emap';
import { createEmapWorkerRuntime } from '@mapseekai/emap/analysis';
import { retainDataset, type FieldProjection } from '@mapseekai/emap/compute';
import type { VectorDataset } from '@mapseekai/emap/data';

export async function readFields(
	data: VectorDataset, version: SnapshotRef, requests: FieldProjection[], signal?: AbortSignal,
) {
	const runtime = createEmapWorkerRuntime({
		urls: { mapshaper: '/assets/emap-worker.js' },
		residentVectorBytes: 64 * 1024 ** 2,
	});
	try {
		const session = await retainDataset(runtime, data, version, signal);
		try {
			const results = [];
			for (const request of requests) {
				const batches = await session.fields(request, signal);
				results.push(batches.flatMap(batch => batch.rows));
			}
			return results;
		} finally {
			await session.dispose();
		}
	} finally {
		await runtime.dispose();
	}
}
```

Use the dataset's actual ID, generation and revision. After reserving memory, `retainDataset` captures the data synchronously before it yields. Later edits to the input cannot alter this worker copy. The method leaves the caller's buffers attached. A session occupies one worker until disposal. If the worker stops, open a new session from the authoritative dataset.

`fields()` selects matching IDs in layer order. It can return several batches for a wide or long table, or none for an empty selection. Each batch includes its corresponding IDs. A missing field from a declared schema yields an own property with value `undefined`. Use `read()` only when you need a complete detached dataset, including the original numeric ID storage type.

## Share decoder capacity

Keep a shared runtime alive until all readers, imports and analysis jobs finish. This example reads one pixel from a file. The host owns the runtime and the reader. If you pass the reader to a workspace, remove the source or close the workspace before you dispose the reader.

```ts
import { createEmapWorkerRuntime } from '@mapseekai/emap/analysis';
import { openGeoTIFF } from '@mapseekai/emap/geotiff';

export async function readFirstCell(file: File, signal?: AbortSignal) {
	const runtime = createEmapWorkerRuntime({
		urls: { geotiff: '/assets/emap-geotiff-worker.js' },
		sizes: { geotiff: 2 },
		limits: { budgets: { residentBytes: 128 * 1024 ** 2 } },
	});
	try {
		const reader = await openGeoTIFF(file, {
			workerRuntime: runtime, workerCount: 2,
			workerScheduling: 'cache-aware', blockCacheBytes: 32 * 1024 ** 2, signal,
		});
		try {
			const base = reader.metadata.levels[0];
			const result = await reader.readWindow({
				level: base.id, window: [0, 0, 1, 1], samples: [0],
			}, signal);
			return result.data[0][0];
		} finally {
			reader.dispose();
			await reader.settled;
		}
	} finally {
		await runtime.dispose();
	}
}
```

A local reader holds a primary worker session until it closes. `workerCount` accepts 1–4 and defaults to two on machines with at least three logical cores, one otherwise. The default `'spatial'` scheduler routes requests by location. Use `'cache-aware'` for repeated tiled reads. It favors replicas with matching blocks. Row-striped levels use the primary. Check `source.getProcessingStats()?.workerScheduling` on the GeoTIFF reader to confirm the configured mode. Adjust `blockCacheBytes` between 8 and 256 MiB across the reader's replicas.

For GeoPackage, pass `workerUrl`, `workerRuntime` and an optional `signal` to `importGeoPackageInWorker(bytes, options)`. If you set `transferInput: true`, supply a view that spans its entire owned ArrayBuffer. The worker takes ownership of the buffer. The default copies the input. The runtime's pool URL takes precedence over a per-request URL.

## Size the pools

| Default for `createEmapWorkerRuntime()` | Limit |
| --- | --- |
| `sizes` | 1 for `mapshaper`, 4 for `geometry`, 8 for `geotiff` and 2 for `geopackage` |
| `limits` | 15 workers, 4 active tasks, 1 preparing task and 64 queued tasks |
| Queue and execution timeouts | 120 seconds each, unless a task sets its own deadline |
| `limits.budgets.residentBytes` | 256 MiB across consumers of this runtime |
| Idle timeout | 30 seconds for idle workers eligible for retirement |

These budgets govern task admission. Browser memory also includes live data, files, decoder scratch buffers, canvases and device allocations. Use `runtime.diagnostics()` to inspect pool capacity and `runtime.stats.reserved` to inspect memory reservations. A cancelled request can reject while the worker still holds its slot. Close views before workspaces, then dispose any borrowed readers you own. Release the shared runtime last. Await reader cleanup and runtime disposal before measuring the released resources.

If a new file cannot acquire a primary reader, close unused readers first. Check the GeoTIFF pool size and global worker limit. For a cache admission failure, reduce the number of open images or the per-source block cache. Hand the same runtime to each participating client to enforce a combined budget.
