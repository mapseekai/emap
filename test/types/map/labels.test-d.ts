import type { LabelOptions, LayerSpecification } from '../../../src/runtime/contracts';
import type { Emap } from '../../../src';
declare const map: Emap;
const label: LabelOptions = {
  field: 'name',
  fontSize: 16,
  fontStack: ['Noto Sans Regular', 'Noto Sans CJK Regular'],
  color: '#222222',
  haloWidth: 2,
  placement: 'auto',
  priority: ['get', 'rank'],
};
const layer: LayerSpecification = { id: 'roads', source: 'roads', type: 'line', label };
map.addLayer(layer);
map.setLabel('roads', label);
map.setLabel('roads');
// @ts-expect-error labels are not a separate render layer type
const wrong: LayerSpecification = { id: 'text', source: 'roads', type: 'text' };
void wrong;
// @ts-expect-error arbitrary code callbacks are not a label expression
map.setLabel('roads', { text: (record: unknown) => String(record) });
