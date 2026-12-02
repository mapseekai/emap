import type { ParsedCommand } from '../../../integrations/mapshaper/adapter';
import { EMAP_THEME_COLORS } from '../../../shared/theme-colors';
import { bumpAttributeVersion } from '../../../shared/types/mapshaper-types';
import { resolveLayerInList } from '../../../domain/source/layer-utils';
import { Err, type OpResult } from '../../../shared/op-result';
import type { ClassificationResult, ClassifyFeaturesOptions } from '../types';
import type { OpContext } from './_context';
import {
  equalIntervalBreaks,
  niceBreaks,
  quantileBreaks,
  summarizeCategorical,
  summarizeSequential,
  isNullish,
} from './_classify-breaks';

export async function classifyFeatures(
  ctx: OpContext,
  opts: ClassifyFeaturesOptions,
): Promise<OpResult<ClassificationResult>> {
  const source = ctx.host._sources.get(opts.source);
  const dataset = source?.getDataset?.();
  if (!source || !dataset) return Err.notFound('source', opts.source);
  const layer = resolveLayerInList(dataset.layers, opts.target);
  if (!layer) return Err.notFound('layer', opts.target);
  const table = layer.data;
  const records = table?.getRecords?.();
  const count = records?.length ?? table?.size?.() ?? layer.shapes?.length ?? 0;
  if (opts.colors.length === 0) return Err.validation('colors', 'at least one color required');

  const values = Array.from({ length: count }, (_, id) => {
    const row = records ? records[id] : table?.getRecordAt?.(id);
    return row?.[opts.field];
  });
  if (
    count > 0 &&
    values.every((v) => v === undefined) &&
    !table?.getFields?.().includes(opts.field) &&
    !layer.fields?.some((field) => field.name === opts.field)
  ) {
    return Err.validation('field', `field "${opts.field}" not found`);
  }

  const nullColor = opts.nullValue ?? EMAP_THEME_COLORS.muted;
  const otherColor = opts.otherColor ?? nullColor;
  const saveAs = opts.saveAs ?? 'fill';
  const options: Record<string, unknown> = {
    field: opts.field,
    colors: opts.colors,
    save_as: saveAs,
    null_value: nullColor,
  };
  if (opts.invert) options.invert = true;

  let result: ClassificationResult;

  if (opts.method === 'categorical') {
    const categories =
      opts.categories ?? ([...new Set(values.filter((v) => !isNullish(v)))] as (string | number)[]);
    if (categories.length !== opts.colors.length) {
      return Err.validation(
        'colors',
        `colors.length must equal categories.length (${categories.length})`,
      );
    }
    const { counts, otherCount, nullCount } = summarizeCategorical(values, categories);
    options.method = 'categorical';
    options.categories = categories;
    options.other = otherColor;
    result = {
      kind: 'categorical',
      categories: [...categories],
      colors: [...opts.colors],
      counts,
      otherColor,
      otherCount,
      nullColor,
      nullCount,
      saveAs,
      featureCount: count,
    };
  } else {
    const numeric = values.filter((v): v is number => typeof v === 'number' && !Number.isNaN(v));
    if (numeric.length === 0) {
      return Err.validation('field', `field "${opts.field}" has no numeric values`);
    }
    const nullish = values.filter(isNullish).length;
    if (numeric.length !== values.length - nullish) {
      return Err.validation('field', `field "${opts.field}" is not numeric`);
    }
    const classes = opts.classes ?? 4;
    if (opts.breaks === undefined && (!Number.isInteger(classes) || classes < 2)) {
      return Err.validation('classes', 'classes must be an integer >= 2');
    }
    const sorted = numeric.sort((a, b) => a - b);
    const breaks =
      opts.breaks ??
      (opts.method === 'quantile'
        ? quantileBreaks(sorted, classes)
        : opts.method === 'nice'
          ? niceBreaks(sorted[0], sorted[sorted.length - 1], classes)
          : equalIntervalBreaks(sorted[0], sorted[sorted.length - 1], classes));
    if (opts.colors.length !== breaks.length + 1) {
      return Err.validation(
        'colors',
        `colors.length must equal breaks.length + 1 (${breaks.length + 1})`,
      );
    }
    const { counts, nullCount } = summarizeSequential(values, breaks);
    options.breaks = breaks;
    result = {
      kind: 'sequential',
      method: opts.method,
      breaks: [...breaks],
      colors: [...opts.colors],
      counts,
      nullColor,
      nullCount,
      saveAs,
      featureCount: count,
    };
  }

  const commands: ParsedCommand[] = [
    { name: 'target', options: { target: opts.target } },
    { name: 'classify', options },
  ];
  const ran = await ctx.runDatasetCommandParsed(
    opts.source,
    commands,
    `Classify ${opts.target} by ${opts.field}`,
  );
  if (!ran.ok) return ran as OpResult<never>;
  bumpAttributeVersion(ctx.host._sources.get(opts.source)?.getDataset?.());
  return { ok: true, value: result };
}
