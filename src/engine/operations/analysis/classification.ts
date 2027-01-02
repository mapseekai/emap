import type {
  Classification,
  ClassificationMethod,
  RowScalar,
} from '../../../domain/operations/attributes';
import type { ColumnEdit } from './column-writes';
import { writeColumn } from './column-writes';
import { assertField, readCell, numeric, optionalFlag, scalar } from './row-expressions';
import { invalid, text } from './scope';
import type { CommitOutcome } from '../../../domain/edit/changes';

function palette(input: unknown) {
  if (!Array.isArray(input) || !input.length || input.length > 1024)
    invalid('Expected one to 1024 colors');
  return Array.from(input, (value: unknown) => text(value));
}
function uniform(lo: number, hi: number, classes: number) {
  return Array.from({ length: classes - 1 }, (_, i) => {
    const ratio = (i + 1) / classes;
    return numeric(lo * (1 - ratio) + hi * ratio);
  });
}

function sequential(
  values: readonly number[],
  method: ClassificationMethod,
  classes: number,
  signal: AbortSignal,
) {
  if (!values.length) invalid('Expected at least one numeric observation');
  const sorted = values.slice().sort((a, b) => a - b);
  signal.throwIfAborted();
  if (method === 'quantile')
    return Array.from(
      { length: classes - 1 },
      (_, i) => sorted[Math.floor(((i + 1) * (sorted.length - 1)) / classes)],
    );
  const lo = sorted[0],
    hi = sorted[sorted.length - 1];
  if (lo === hi) return Array<number>(classes - 1).fill(lo);
  if (method === 'nice') {
    const step = (hi - lo) / classes;
    const magnitude = 10 ** Math.floor(Math.log10(step));
    const fraction = step / magnitude;
    const unit = (fraction >= 5 ? 5 : fraction >= 2.5 ? 2.5 : fraction >= 2 ? 2 : 1) * magnitude;
    const start = Math.floor(lo / unit) * unit;
    const end = Math.ceil(hi / unit) * unit;
    if (Number.isFinite(start) && Number.isFinite(end) && start < end)
      return uniform(start, end, classes).map((value) => Number(value.toPrecision(14)));
  }
  return uniform(lo, hi, classes);
}

function upperClass(value: number, breaks: readonly number[]) {
  let lo = 0,
    hi = breaks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (value >= breaks[mid]) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
function category(value: unknown) {
  const key = scalar(value);
  if (key === null) invalid('Null has its own palette entry');
  return key;
}
function categoricalValues(raw: unknown, colors: string[]) {
  if (raw === undefined) return;
  if (!Array.isArray(raw) || raw.length !== colors.length)
    invalid('Each category needs exactly one color');
  const items = Array.from(raw, category);
  if (new Set(items).size !== items.length) invalid('Duplicate category');
  return items;
}

function cutPoints(raw: unknown, colors: string[]) {
  if (raw === undefined) return;
  if (!Array.isArray(raw) || raw.length + 1 !== colors.length)
    invalid('Each interval needs exactly one color');
  const cuts = Array.from(raw, numeric);
  for (let i = 1; i < cuts.length; i++)
    if (cuts[i] <= cuts[i - 1]) invalid('Breaks must be strictly increasing');
  return cuts;
}
function legend(options: Record<string, unknown>) {
  const { method } = options;
  const colors = palette(options.colors);
  if (optionalFlag(options.invert)) colors.reverse();
  const saveAs = options.saveAs === undefined ? 'fill' : text(options.saveAs);
  const nullColor = options.nullValue === undefined ? '#999999' : text(options.nullValue);
  const common = { colors, saveAs, nullColor };
  if (method === 'categorical') {
    if (options.breaks !== undefined || options.classes !== undefined)
      invalid('Categorical palettes need distinct categories');
    const categories = categoricalValues(options.categories, colors);
    const otherColor = options.otherColor === undefined ? nullColor : text(options.otherColor);
    return { ...common, kind: 'categorical' as const, categories, otherColor };
  }
  if (method !== 'quantile' && method !== 'equal-interval' && method !== 'nice')
    invalid('Unknown classification method');
  if (options.categories !== undefined || options.otherColor !== undefined)
    invalid('Use category options only for categorical fields');
  const breaks = cutPoints(options.breaks, colors);
  const classes = options.classes ?? (breaks === undefined ? 4 : breaks.length + 1);
  if (classes !== colors.length || colors.length < 2)
    invalid('Supply one color per class and at least two classes');
  const sequentialMethod: ClassificationMethod = method;
  return { ...common, kind: 'sequential' as const, method: sequentialMethod, classes, breaks };
}

export function planClassification(edit: ColumnEdit, options: Record<string, unknown>) {
  const field = assertField(edit.rows, options.field);
  const spec = legend(options);
  const { colors, saveAs, nullColor } = spec;
  return {
    bytes: edit.rows.size * 40,
    compute(signal: AbortSignal) {
      const values: RowScalar[] = [];
      const numericValues: number[] = [];
      const counts = colors.map(() => 0);
      const seen = new Set<string | number | boolean>();
      const featureCount = edit.rows.size;
      let nullCount = 0,
        otherCount = 0;
      for (let i = 0; i < featureCount; i++) {
        signal.throwIfAborted();
        const value = scalar(readCell(edit.rows.record(i), field));
        values.push(value);
        if (value === null) nullCount++;
        else if (spec.kind === 'sequential') numericValues.push(numeric(value));
        else if (!spec.categories) {
          seen.add(value);
          if (seen.size > colors.length) invalid('Expected enough colors for all categories');
        }
      }
      const common = { nullColor, colors, nullCount, counts, saveAs, featureCount };
      let classification: Classification;
      let bucket: (value: NonNullable<RowScalar>) => number | undefined;
      if (spec.kind === 'categorical') {
        const categories = spec.categories ?? [...seen];
        if (categories.length !== colors.length) invalid('Expected one color for each category');
        const bins = new Map(categories.map((value, index) => [value, index]));
        bucket = (value) => bins.get(value);
        classification = {
          ...common,
          kind: 'categorical',
          categories,
          otherColor: spec.otherColor,
          otherCount: 0,
        };
      } else {
        if (!numericValues.length) invalid('Expected a nonempty numeric field');
        const breaks = spec.breaks ?? sequential(numericValues, spec.method, spec.classes, signal);
        bucket = (value) => upperClass(numeric(value), breaks);
        classification = { ...common, kind: 'sequential', method: spec.method, breaks };
      }
      const column = values.map((value) => {
        signal.throwIfAborted();
        if (value === null) return nullColor;
        const index = bucket(value);
        if (index === undefined) {
          otherCount++;
          return spec.kind === 'categorical' ? spec.otherColor : nullColor;
        }
        counts[index]++;
        return colors[index];
      });
      if (classification.kind === 'categorical') classification = { ...classification, otherCount };
      const changes = writeColumn(
        edit,
        saveAs,
        Array.from(edit.layer.featureIds),
        column,
        'string',
      );
      return { changes, summarize: (commit: CommitOutcome) => ({ commit, classification }) };
    },
  };
}
