# Choose and measure a renderer

Use `createViewer` to display a map. Choose `createEditor` if the map also needs editing tools. Both factories accept the same renderer settings. Give the container a nonzero width and height before mounting the map.

| `renderer` | When to use it |
| --- | --- |
| `'canvas2d'` | The default. Use it for a browser that lacks a suitable GPU device or for a reference image. |
| `'webgl2'` | Use hardware rendering on a browser that can create a WebGL2 context. |
| `'webgpu'` | Use a browser with a WebGPU adapter in a secure context. |

## Choose a default for a group of maps

`viewerPreset` and `editorPreset` install a shared painter factory at runtime. Replace it once when creating the preset. Each map still owns its canvas and device. A map can override the default with its `renderer` option.

```ts
import { replacePlugin } from '@mapseekai/emap/runtime';
import { canvasPainterPlugin, webglPainterPlugin } from '@mapseekai/emap/presets/viewer';
import { editorPreset, createEditor } from '@mapseekai/emap/presets/editor';

const preset = replacePlugin(editorPreset, canvasPainterPlugin, webglPainterPlugin);
const map = await createEditor({ container: 'map', preset });
await map.dispose();
```

Use the same preset to create a workspace shared by multiple editors. For a borrowed runtime, supply `plugins: preset.runtime` to `createRuntime` or install an equivalent factory before creating the workspace. The runtime also offers `webgpuPainterPlugin`. The map's `renderPlugin` connects the chosen painter to navigation, hit testing and editing. Leave this plugin in the map group when switching backends.

## Mount a viewer

The example draws a blue point at the center of the map. Pass an element to `mountStation`. The viewer also accepts an element ID as `container`. Await the factory before you add data.

```ts
import { createViewer } from '@mapseekai/emap/presets/viewer';
import type { Renderer } from '@mapseekai/emap';
import '@mapseekai/emap/style.css';

export async function mountStation(container: HTMLElement, renderer: Renderer = 'webgl2') {
	const map = await createViewer({ container, renderer });
	try {
		await map.addSource('stations', {
			type: 'vector',
			data: { type: 'Point', coordinates: [120.2, 30.3] },
		});
		map.addLayer({
			id: 'stops', source: 'stations', type: 'circle',
			paint: { 'circle-color': '#145abc', 'circle-radius': 6 },
		});
		map.fitBounds([120.1, 30.2, 120.3, 30.4]);
		return map;
	} catch (error) {
		await map.dispose();
		throw error;
	}
}
```

The factory rejects if the selected backend cannot initialize. If your app offers a fallback, retry with `'canvas2d'` after handling the initialization error. Check the active backend with `map.getRenderer()`. To change backends, create another map. To share data between renderers, import it into an application-owned workspace first. Pass the workspace to both maps and add display layers to each. A viewer that borrows a workspace defaults to read-only.

Subscribe to `map.on('error', ({ error }) => …)` for failures after startup. If GPU recovery fails, call `await map.rendering.recoverDevice()` to retry. Recovery can replace the canvas, so attach host controls to the container. Call `await map.dispose()` when the view closes. Dispose a shared workspace after all its maps close.

While a device is lost the map stops returning hits from its last frame and counts recovery as pending. A skipped submission emits no `render` event. After recovery, wait for a new frame before querying the view. The `recoverDevice()` promise covers device replacement. Register a one-shot `render` listener immediately after it resolves, before yielding to the next animation frame. Handle errors and disposal while waiting. A render event indicates submission. Use `probeCompletion()` if you also need a device completion signal where supported.

On the first recovered frame, the painter rebuilds visible vector meshes on the GPU and skips speculative prefetch. This avoids a change in edge coverage from a temporary Canvas overlay. Dense views may require extra submission time and working memory on that frame. Subsequent frames resume incremental scheduling. If recovery repeatedly exceeds available resources, reduce the visible layers or open a Canvas2D map on the same workspace. Remote tiles and glyphs still load asynchronously. Compare images at matching viewport, DPR, style, resource readiness and data revision.

## Bound geometry reuse

Set `gpuMeshBudgetBytes` in the viewer or editor options to control how much geometry a GPU map retains between frames. The default is 128 MiB per map. A budget of zero evicts all cached geometry after submission. The setting also applies to a replacement device. Lower budgets trade memory for extra uploads, so compare `residentBytes`, `evictions` and `initialBytes` during navigation. Working buffers for the current frame, textures, attachments and driver allocations can exceed this budget. Canvas2D has no GPU mesh cache.

## Control display detail

Polygon interiors and outlines have independent opacity. Set `fill-opacity` to zero to keep only an outline with a visible `line-color`. Both `fill-opacity` and `line-opacity` default to one.

Full arc detail is the default. For dense lines or polygons, call `map.setGeometryLod({ pixelTolerance: 0.75 })`. A larger tolerance permits more simplification. Enable `map.setScreenPathFiltering(true)` to suppress consecutive vertices in the same display pixel. Both settings apply to this map. Edits, exports and other maps keep the source coordinates.

Read `map.geometryStats(sourceId)` for an accessible vector source to compare `original` and `displayed` arc vertex counts before screen filtering. These counts cover the dataset, including any other sources that share its arcs. Restore full detail with `map.setGeometryLod(false).setScreenPathFiltering(false)`.

## Measure a frame

Use the same source, camera, display dimensions, pixel ratio and styles for each run. Include the sample count, median and spread for each backend. Report the first visible frame separately from repeated navigation. Enable timing before the interaction. Inspect the counters after the device has had time to return samples.

```ts
import type { MapInstance } from '@mapseekai/emap';

export function recordFrames(map: MapInstance) {
	const { rendering } = map;
	rendering.enableTiming(true);
	const stop = map.on('render', ({ frame }) => {
		const { cpuSubmitMs, pending } = rendering.stats();
		console.log({ frame, cpuSubmitMs, pending });
	});
	rendering.requestRender();
	return async () => {
		stop();
		try {
			const completionMs = await rendering.probeCompletion();
			return { completionMs, stats: rendering.stats() };
		} finally {
			rendering.enableTiming(false);
		}
	};
}
```

Save the function returned by `recordFrames(map)`. After interacting, await that function once before closing the map. A `render` event marks a submitted frame. Images, fonts and projected geometry can still be pending. For benchmark runs, sample outside the render listener to avoid logging overhead.

| Observation | Interpretation |
| --- | --- |
| `frames`, `pending` | Submitted frames and the current count of queued redraws, display projections, layer reads, symbol loads and device recovery. A zero count does not imply GPU completion or a successful load. Check errors separately. |
| `cpuSubmitMs` | CPU time to prepare and submit the latest frame. |
| `initialBytes`, `rangeBytes`, `rangeWrites` | Bytes uploaded to newly allocated geometry buffers, bytes rewritten, and mesh updates with at least one range write. |
| `reallocations`, `reallocationReasons` | Replacement allocations by cause. A new slot, a changed layout, an outstanding frame, disabled local uploads, transient geometry or a failed range write can require a fresh buffer. |
| `residentBytes`, `peakResidentBytes` | Current and peak bytes tracked by this map's geometry cache. A single feature can span several buffers. |
| `timestampSupported`, `gpuTimings`, `gpuTimingFailures` | Device support, asynchronous GPU samples in milliseconds, and failed queries. Report missing samples as unavailable. |
| `probeCompletion()` | Elapsed time until the host observes GPU completion, including polling delay. Returns `undefined` when unavailable or after a five-second timeout. |
| `memory?.nominalKnownGpuBytes` | Estimated bytes for known GPU allocations. Driver and browser overhead require separate measurement. |

See [symbols and labels](symbols-and-labels.md) for text and point images and [raster display](raster-gpu.md) for tile progress.
