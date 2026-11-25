import { Err } from '../../../shared/op-result';
import type { FilterSliversOptions } from '../types';
import { defineLayerOp } from './_define';

export const filterSlivers = defineLayerOp<FilterSliversOptions>({
  name: 'filterSlivers',
  command: 'filter-slivers',
  label: (o) => `Filter slivers ${o.target}`,
  validate: (o) => {
    if (typeof o.minArea !== 'number' || !Number.isFinite(o.minArea) || o.minArea <= 0) {
      return Err.validation('minArea', 'must be a positive finite number');
    }
  },
  options: (o) => {
    const options: Record<string, unknown> = { min_area: String(o.minArea) };
    if (o.weighted) options.weighted = true;
    return options;
  },
});
