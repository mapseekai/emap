import type { ParsedCommand } from '../../../integrations/mapshaper/adapter';
import type { MapshaperDataset, MapshaperLayer } from '../../../shared/types/mapshaper-types';
import { Err, type OpResult } from '../../../shared/op-result';
import type { OpContext } from './_context';
import { resolveOperationLayer } from './_targets';

type LayerCommandOptions = ParsedCommand['options'] & { ok?: never };

export interface LayerOpDefinition<O extends { source: string; target?: string }> {
  name: string;
  command: string;
  label: (opts: O) => string;
  /**
   * 'required' (default) resolves the target layer and emits `-target`;
   * 'optional' skips both when `opts.target` is undefined (mapshaper CLI
   * default: whole dataset).
   */
  target?: 'required' | 'optional';
  geometry?: 'polygon' | 'polyline';
  preResolve?: (opts: O) => OpResult | void;
  preGate?: (
    opts: O,
    layer: MapshaperLayer | undefined,
    dataset: MapshaperDataset,
  ) => OpResult | void;
  expressions?: (opts: O) => Array<string | undefined>;
  validate?: (
    opts: O,
    layer: MapshaperLayer | undefined,
    dataset: MapshaperDataset,
  ) => OpResult | void;
  options: (
    opts: O,
    layer: MapshaperLayer | undefined,
    dataset: MapshaperDataset,
  ) => LayerCommandOptions | OpResult<never>;
}

export function defineLayerOp<O extends { source: string; target?: string }>(
  def: LayerOpDefinition<O>,
): (ctx: OpContext, opts: O) => Promise<OpResult> {
  return async (ctx, opts) => {
    const early = def.preResolve?.(opts);
    if (early) return early;

    const source = ctx.host._sources.get(opts.source);
    if (!source) return Err.notFound('source', opts.source);
    const dataset = source.getDataset();
    if (!dataset) return Err.notFound('source', opts.source);

    let layer: MapshaperLayer | undefined;
    if (def.target !== 'optional' || opts.target !== undefined) {
      if (opts.target === undefined) return Err.validation('target', 'is required');
      const result = resolveOperationLayer(dataset, opts.target);
      if (!result.ok) return result;
      layer = result.value;
    }
    if (layer && def.geometry && layer.geometry_type !== def.geometry) {
      return Err.validation(
        'target',
        `expected ${def.geometry} layer, got ${layer.geometry_type ?? 'unknown'}`,
      );
    }

    const preGate = def.preGate?.(opts, layer, dataset);
    if (preGate) return preGate;

    const expressions = def.expressions?.(opts);
    if (expressions && !ctx.host._allowExpressionEvaluation(expressions, def.name)) {
      return Err.expressionDisabled(def.name);
    }

    const invalid = def.validate?.(opts, layer, dataset);
    if (invalid) return invalid;

    const commands: ParsedCommand[] = [];
    if (opts.target !== undefined) {
      commands.push({ name: 'target', options: { target: opts.target } });
    }
    const options = def.options(opts, layer, dataset);
    if (options.ok !== undefined) return options;
    commands.push({ name: def.command, options });
    return ctx.runDatasetCommandParsed(opts.source, commands, def.label(opts));
  };
}
