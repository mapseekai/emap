import { Err, type OpResult } from '../../../shared/op-result';
import type { MergeLayersOptions } from '../types';
import type { OpContext } from './_context';
import { resolveCommaTargets } from './_targets';

export async function mergeLayers(ctx: OpContext, opts: MergeLayersOptions): Promise<OpResult> {
  if (!opts.targets || opts.targets.length < 2) {
    return Err.validation('targets', 'must supply at least 2 target layers');
  }
  const source = ctx.host._sources.get(opts.source);
  if (!source) return Err.notFound('source', opts.source);
  const dataset = source.getDataset();
  if (!dataset) return Err.notFound('source', opts.source);

  const resolved = resolveCommaTargets(dataset, opts.targets);
  if (!resolved.ok) return resolved;
  const { targetList, layers } = resolved.value;

  if (!opts.force) {
    const firstGeom = layers[0]?.geometry_type;
    const allSame = layers.every((l) => l?.geometry_type === firstGeom);
    if (!allSame) {
      return Err.validation(
        'targets',
        'targets have mixed geometry types; pass `force: true` to merge anyway',
      );
    }
  }

  const mergeOpts: Record<string, unknown> = {};
  if (opts.name && opts.name.trim()) mergeOpts.name = opts.name;
  if (opts.force) mergeOpts.force = true;
  if (opts.flatten) mergeOpts.flatten = true;

  return ctx.runDatasetCommandParsed(
    opts.source,
    [
      { name: 'target', options: { target: targetList } },
      { name: 'merge-layers', options: mergeOpts },
    ],
    `Merge ${targetList}`,
    undefined,
    opts.targets,
  );
}
