import type { ExplodeOptions } from '../types';
import { defineLayerOp } from './_define';

export const explodeLayer = defineLayerOp<ExplodeOptions>({
  name: 'explodeLayer',
  command: 'explode',
  label: (o) => `Explode ${o.target}`,
  options: () => ({}),
});
