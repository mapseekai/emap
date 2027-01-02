# Display a GeoTIFF and read native samples

Use a raster source for a read-only grid. A workspace owns the source and exposes metadata and numeric windows through `rasters`. Each map controls its own layer order, bands, stretch and opacity. Install `rasterDisplayPlugin` for file import controls, display bounds and tile diagnostics.

## Open a local file

Pass a GeoTIFF or BigTIFF file and a sized element to `showElevation`. The example displays band zero as grayscale. Deploy [the GeoTIFF worker](worker-runtime.md) at the URL in the example. Choose `'webgl2'` or `'webgpu'` to composite the map on the GPU. The same code works with `'canvas2d'`.

```ts
import { composePresets, createViewer, rasterPlugin, viewerPreset, type Renderer } from '@mapseekai/emap';
import { rasterDisplayPlugin } from '@mapseekai/emap/display';
import '@mapseekai/emap/style.css';

export async function showElevation(
	container: HTMLElement, file: File, renderer: Renderer = 'canvas2d',
) {
	const preset = composePresets(viewerPreset, { workspace: [rasterPlugin] });
	const map = await createViewer({ container, renderer, preset, plugins: [rasterDisplayPlugin] });
	try {
		map.on('rastererror', ({ layerId, error }) => console.error(layerId, error));
		await map.raster.addFile('dem', file, {
			workerUrl: '/assets/emap-geotiff-worker.js',
			workerCount: 2,
			style: { bands: [0], stretch: 'percentile', resampling: 'bilinear' },
		});
		map.fitBounds(await map.raster.getBounds('dem'));
		return map;
	} catch (error) {
		await map.dispose();
		throw error;
	}
}
```

By default, the main file and its companion share a 2 GiB import limit. For larger native files, set `limits: { maxInputBytes: 8 * 1024 ** 3 }` on the workspace or on a viewer that creates its own workspace. The GeoTIFF example uses this 8 GiB policy. A view attached to an existing workspace inherits its limits and rejects overrides.

Native `File` and `Blob` inputs support windowed reads. An original larger than 2 GiB requires valid internal overviews or a matching `overviewFile`. The reader validates these before decoding pixels. The combined limit for inputs that require a full `arrayBuffer()` copy stays at 2 GiB even when the workspace accepts larger files. Decoded block and cache limits apply to all sources.

`addFile` creates a source and a display layer with the same ID. It resolves with metadata. Tiles arrive asynchronously. Inspect `map.raster.getStats()` for queued reads, active reads, presented tiles and pending frames. Use `map.raster.getProcessingStats('dem')` for decoder diagnostics when available.

Supply a north-up grid with a pixel transform. Rectify rotated or sheared grids before import. If the file lacks a recognized CRS, pass `crs` in the file options. For an external overview, pass `overviewFile` with the original name plus `.ovr`, such as `terrain.tif.ovr`. The reader also discovers internal overviews. Pass `signal` to cancel an import.

## Read a value before or after styling

The following function reads a small window at full resolution. It works on a workspace without a map. Pass the source ID to `rasters`. Windows use integer pixel coordinates in the chosen level. The right and bottom edges are exclusive. Compare samples against the band's `noData` value before aggregating them.

```ts
import type { Workspace } from '@mapseekai/emap';

export async function readCorner(workspace: Workspace, sourceId: string, signal?: AbortSignal) {
	const image = workspace.rasters.describe(sourceId);
	const level = image.levels[0];
	const result = await workspace.rasters.readWindow(sourceId, {
		level: level.id,
		window: [0, 0, Math.min(64, level.width), Math.min(64, level.height)],
		samples: [0],
	}, signal);
	return { values: result.data[0], noData: image.bands[0].noData };
}
```

For a pixel under the pointer, pass a **display layer ID** and container-relative CSS pixels to `await map.readPixel('dem', [x, y])`. A raster hit has `kind: 'raster'`, `col`, `row` and the original sample values. The lookup uses the current camera and CRS, including immediately after a view change. Hidden layers, unavailable sources and points outside the image return `undefined`. If the camera, layer or source changes during a read, the promise can reject. Retry against the next rendered frame if the pointer still targets that layer.

Use `map.raster.setStyle('dem', { opacity: 0.6, stretch: 'minmax' })` to change the appearance. Select one zero-based band for grayscale or three in RGB order. Supply one increasing pair in `ranges` per selected band to compare images on the same scale. Use nearest-neighbor sampling for classes. Bilinear resampling blends adjacent values. Display changes preserve native samples, georeferencing and band statistics.

## Share a source between views

A viewer that borrows a workspace defaults to read-only. Install the reader when creating the shared workspace with `createWorkspace({ plugins: [rasterPlugin] })`. Import shared files through that workspace.

1. Register the file once with `await workspace.addSource('dem', { type: 'raster', data: file })`. For a remote cloud-optimized GeoTIFF, pass the URL string as `data`. The server must support byte ranges and expose `Content-Range`.
2. Pass the workspace to each map. Install `rasterDisplayPlugin` in each viewer that needs raster controls.
3. Add a display layer to each map with `map.addLayer({ id: 'terrain', type: 'raster', source: 'dem' })`. Each map can apply its own style.
4. Call `map.fitBounds(await map.raster.getBounds('terrain'))` to fit the projected extent. Use the native CRS or the geographic and Web Mercator transform pair.

For local decoding, call `openGeoTIFF` from `@mapseekai/emap/geotiff` when you need a shared worker runtime or a decoded-block cache limit. Register the returned reader with `await workspace.addSource('dem', { type: 'raster', data: reader })`. The workspace borrows a reader you open. Release that reader after closing all consumers. See [worker ownership and scheduling](worker-runtime.md).

## Track display cost and release resources

The renderer selects an overview and plans 256-pixel tiles for the current view. A reader can return a colorized tile or raw samples for local conversion. The scene composites the resulting RGBA images on the selected [renderer](renderer-backends.md). Measure decoding and upload separately. Read `map.raster.getStats().cachedBytes` for the window and decoded-block cache footprint. On GPU backends, use the change in `map.rendering.stats().pixelTextureUploadedBytes` to estimate texture transfer volume across the map.

Use `map.removeLayer(id)` to detach a view while retaining its data. For a file imported by `addFile`, `await map.raster.remove(id)` also attempts to unload the owned source after its last local layer closes. Remove references in other maps before unloading a shared source. Use `await workspace.removeSource(sourceId)` for a workspace import. Call `await map.dispose()` on unmount and `await workspace.dispose()` after the last borrower closes.
