import type {
  LayerSpecification,
  SymbolStyle,
  SymbolLayout,
  SymbolPaint,
  SymbolImage,
  SymbolLabeling,
  SymbolIconSettings,
} from '../../../src/runtime/contracts';
import type { Emap } from '../../../src';
declare const map: Emap;
const image: SymbolImage = { url: '/marker.png', size: [24, 32] };
const layout: SymbolLayout = {
  'icon-image': 'marker',
  'icon-anchor': 'bottom',
  'text-font': ['Noto Sans Bold'],
  'text-field': ['get', 'name'],
  'text-offset': [0, 1.2],
};
const paint: SymbolPaint = { 'text-color': '#243447', 'text-halo-width': 1.5, 'icon-opacity': 1 };
const labeling: SymbolLabeling = { placement: 'auto' };
const icon: SymbolIconSettings = { enabled: true };
const symbol: SymbolStyle = { images: { marker: image }, layout, paint, labeling, icon };
const layer: LayerSpecification = { id: 'poi', source: 'poi', type: 'circle', symbol };
map.addLayer(layer);
map.setSymbol('poi', symbol);
map.setSymbol('poi');
map.setSymbol('poi', {
  layout: { 'icon-size': 2, 'text-offset': [0, 1.2] },
  paint: { 'text-color': '#456789' },
});
// @ts-expect-error sizes are scalar
map.setSymbol('poi', { layout: { 'icon-size': ['get', 'size'] } });
// @ts-expect-error text-size belongs in layout
map.setSymbol('poi', { paint: { 'text-size': 18 } });
// @ts-expect-error layout anchors must use a named corner
map.setSymbol('poi', { layout: { 'icon-anchor': [0.5, 1] } });
// @ts-expect-error attaching a symbol does not introduce a standalone symbol layer
map.addLayer({ id: 'text', source: 's', type: 'symbol' });
