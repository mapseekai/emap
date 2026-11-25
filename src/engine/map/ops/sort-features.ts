import { Err } from '../../../shared/op-result';
import type { SortFeaturesOptions } from '../types';
import { defineLayerOp } from './_define';

export const sortFeatures = defineLayerOp<SortFeaturesOptions>({
  name: 'sortFeatures',
  command: 'sort',
  label: (o) => `Sort ${o.target}`,
  preGate: (o) => {
    if ((o.expression ?? '').trim().length === 0) {
      return Err.validation('expression', 'must be a non-empty expression');
    }
  },
  expressions: (o) => [(o.expression ?? '').trim()],
  options: (o) => {
    const options: Record<string, unknown> = { expression: (o.expression ?? '').trim() };
    if (o.descending) options.descending = true;
    return options;
  },
});
