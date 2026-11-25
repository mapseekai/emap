import { Err } from '../../../shared/op-result';
import type { RenameLayerOptions } from '../types';
import { defineLayerOp } from './_define';

export const renameLayer = defineLayerOp<RenameLayerOptions>({
  name: 'renameLayer',
  command: 'rename-layers',
  label: (o) => `Rename ${o.target} → ${(o.name ?? '').trim()}`,
  validate: (o, _layer, dataset) => {
    const newName = (o.name ?? '').trim();
    if (newName.length === 0) return Err.validation('name', 'must be a non-empty string');
    if (newName.includes(',')) return Err.validation('name', 'must not contain `,`');
    if (newName !== o.target) {
      const collision = dataset.layers.some((l) => (l?.name ?? '') === newName);
      if (collision) return Err.validation('name', `another layer already named '${newName}'`);
    }
  },
  options: (o) => ({ names: [(o.name ?? '').trim()] }),
});
