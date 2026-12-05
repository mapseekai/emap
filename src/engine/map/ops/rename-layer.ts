import { DatasetSwapCommand } from '../../../domain/edit/commands/dataset-replace';
import { Err, type OpResult } from '../../../shared/op-result';
import type { RenameLayerOptions } from '../types';
import type { OpContext } from './_context';
import { resolveOperationLayer } from './_targets';

export async function renameLayer(ctx: OpContext, opts: RenameLayerOptions): Promise<OpResult> {
  const name = (opts.name ?? '').trim();
  if (!name) return Err.validation('name', 'must be a non-empty string');
  if (name.includes(',')) return Err.validation('name', 'must not contain `,`');

  const label = `Rename ${opts.target} → ${name}`;
  return ctx.runPreparedEditCommand(opts.source, label, (before, source) => {
    const target = resolveOperationLayer(before, opts.target);
    if (!target.ok) return target;
    const layers = before.layers.map((layer) =>
      layer === target.value ? { ...layer, name } : layer,
    );
    return {
      command: new DatasetSwapCommand({ source, before, after: { ...before, layers }, label }),
      affectedSourceIds: [opts.source],
      value: undefined,
    };
  });
}
