# Label features and add point icons

Attach `symbol` to a vector display layer. Use `type: 'circle'` for point layers. Lines and polygons can carry text. All symbols follow their parent layer's source, filter and visibility.

## Display names from a field

Pass a new viewer and a GeoJSON file of points with a `name` property. The example assumes that the map and data use the same coordinate system. It selects the native point layer by ID so a file with several layers has an unambiguous target.

```ts
import type { MapInstance } from '@mapseekai/emap';

export async function labelStops(map: MapInstance, file: File) {
	await map.addSource('stops', { type: 'vector', format: 'geojson', data: file });
	const source = map.getSource('stops')!;
	const points = source.getLayers().find(layer => layer.geometry_type === 'point');
	if (!points) throw new Error('The file needs a point layer');

	map.addLayer({
		id: 'stop-names', type: 'circle', source: 'stops', 'source-layer': points.id,
		paint: { 'circle-radius': 4, 'circle-color': '#1558bb' },
		symbol: {
			layout: { 'text-field': ['get', 'name'], 'text-size': 14, 'text-offset': [0, -1] },
			paint: { 'text-color': '#192e47', 'text-halo-color': 'white', 'text-halo-width': 1 },
			labeling: { maxLabels: 500 },
		},
	});
	const bounds = source.getBounds();
	if (bounds) map.fitBounds(bounds);
}
```

A string in `text-field` displays literal text. Use `['get', 'name']` to read an attribute. A layer filter such as `['==', ['get', 'open'], true]` limits both the geometry and its labels to matching rows. Other expression operators include `match`, `step` and `interpolate`. The renderer skips empty text. For a multi-layer source, choose the intended layer from `source.getLayers()`. Its ID can differ from the display layer ID passed to `map.setSymbol()`.

## Replace the symbol

Supply a complete style to `setSymbol`. This example adds a pin to the previous layer. Serve the image from your application at `/images/stop.png`. Cross-origin images need a response that permits anonymous use.

```ts
import type { MapInstance } from '@mapseekai/emap';
import type { SymbolStyle } from '@mapseekai/emap/contracts';

export function showPins(map: MapInstance) {
	const pins: SymbolStyle = {
		images: { stop: { url: '/images/stop.png', size: [24, 32] } },
		layout: {
			'icon-image': 'stop', 'icon-anchor': 'bottom',
			'text-field': ['get', 'name'], 'text-size': 14, 'text-offset': [0, -3],
		},
		paint: { 'text-color': '#192e47', 'icon-opacity': 0.9 },
		labeling: { maxLabels: 500 },
	};
	map.setSymbol('stop-names', pins);
	return () => map.setSymbol('stop-names', {
		...pins, layout: { ...pins.layout, visibility: 'none' },
	});
}
```

A loaded icon replaces the point marker. Call the returned function to hide both text and icons and show the underlying circle. To remove the symbol, call `map.setSymbol('stop-names')`. To hide the entire layer, call `map.setLayerVisibility('stop-names', false)`.

## Tune placement

| Setting | Effect |
| --- | --- |
| `layout['text-size']` and `layout['text-offset']` | Size defaults to 14 CSS pixels and accepts 6–96. The renderer multiplies each offset by the text size. Negative y moves text up. |
| `paint['text-halo-width']` | Width in CSS pixels, up to one quarter of the text size. |
| `layout['text-padding']` and `layout['text-allow-overlap']` | Padding expands collision bounds. Set overlap to `true` to skip collision checks for this text. |
| `labeling.priority` | A number or expression such as `['get', 'rank']`. Within a layer, higher values get first choice of space. |
| `labeling.placement` | Use `'horizontal'` to keep text level. Automatic line labels follow the longest visible segment. |
| `labeling.maxLabels` | An integer between 1 and 10,000 per layer. |
| `labeling.minScale` and `labeling.maxScale` | Limit text to a range of CSS pixels per display coordinate unit. |
| `images` and `layout['icon-image']` | Declare up to 32 named images. Each needs a URL and a logical pixel height or a width and height pair. Use `rect: [x, y, width, height]` to crop a sprite in image pixels. The final image dimensions must fit within 512 CSS pixels per side. |
| `layout['icon-size']`, `layout['icon-offset']` and `layout['icon-rotate']` | Size multiplies the image dimensions and offset. Rotation is clockwise in degrees around the anchor. A size of zero hides the icon. |

For text alone, `map.setLabel('stop-names', { field: 'name', fontSize: 14 })` uses a direct label configuration. Clear any attached `symbol` first. A layer with a `symbol` takes its text and image settings from that object.

## Load glyph ranges

The default renderer uses browser fonts. To serve PBF glyphs, add `createGlyphPlugin` to the map. Supply an absolute HTTP or HTTPS URL with both placeholders. The service must provide the requested font stack and 256-code-point ranges.

```ts
import { createViewer } from '@mapseekai/emap/presets/viewer';
import { createGlyphPlugin } from '@mapseekai/emap/display';

export function createLabelViewer(container: HTMLElement) {
	return createViewer({
		container,
		plugins: [createGlyphPlugin({
			url: new URL('/fonts/', location.origin).href + '{fontstack}/{range}.pbf',
			defaultFontStack: ['Noto Sans Regular'],
		})],
	});
}
```

Set `layout['text-font']` to override the default stack for a layer. The map requests ranges on demand. Browser text can appear while the font loads. Subscribe to `map.on('error', …)` to diagnose glyph request failures or broken images. Dispose the viewer when the host removes the map.

See [renderer setup](renderer-backends.md) for a complete viewer lifecycle.
