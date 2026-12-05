import { Err } from '../../../shared/op-result';
import type { DivideOptions } from '../types';
import { defineLayerOp } from './_define';
import { validateFieldList } from './_fields';
import { resolveOperationLayer } from './_targets';

export const divideLayer = defineLayerOp<DivideOptions>({
  name: 'divideLayer',
  command: 'divide',
  geometry: 'polyline',
  label: (o) => `Divide ${o.target}`,
  options: (o, _layer, dataset) => {
    const divider = resolveOperationLayer(dataset, o.divider, 'divider');
    if (!divider.ok) return divider;
    const dividerLayer = divider.value;
    if (dividerLayer.geometry_type !== 'polygon') {
      return Err.validation(
        'divider',
        `expected polygon layer, got ${dividerLayer.geometry_type ?? 'unknown'}`,
      );
    }
    const fields = validateFieldList('fields', o.fields);
    if (!fields.ok) return fields;
    const divideOpts: Record<string, unknown> = { source: o.divider };
    if (fields.value.length > 0) divideOpts.fields = fields.value;
    if (o.force) divideOpts.force = true;
    return divideOpts;
  },
});
