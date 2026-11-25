import type { DropLayerOptions } from '../types';
import { defineLayerOp } from './_define';

export const dropLayer = defineLayerOp<DropLayerOptions>({
  name: 'dropLayer',
  command: 'drop',
  label: (o) => `Drop ${o.target}`,
  options: () => ({}),
});
