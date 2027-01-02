import { planFill } from './fill';
import { planJoin } from './join';
import { fieldList, writeColumn, type ColumnEdit } from './column-writes';
import { planClassification } from './classification';
import type { RowScalar } from '../../../domain/operations/attributes';
import type { FeatureId } from '../../../domain/data/dataset';
import type { Change, CommitOutcome } from '../../../domain/edit/changes';

import type {
  Execution,
  OutputPolicy,
  OperationResources,
} from '../../../domain/operations/contract';
import type { LocatedLayer } from '../../workspace/layers';
import type { OperationRegistry } from '../registry';
import { type AnalysisContext, invalid, text, object, resolve, withLease } from './scope';
import { compileRow, layerRows, optionalFlag, empty, where } from './row-expressions';

type RowProjection = (signal: AbortSignal) => Change[];
function calculate(edit: ColumnEdit, opts: Record<string, unknown>): RowProjection {
  const field = text(opts.field);
  const expression = compileRow(edit.rows, opts.expression);
  const selected = where(edit.rows, opts.where);
  const type = opts.type;
  if (
    type !== undefined &&
    type !== 'boolean' &&
    type !== 'int32' &&
    type !== 'string' &&
    type !== 'float64'
  )
    invalid('Invalid column type');
  return (signal) => {
    const ids: FeatureId[] = [];
    const values: RowScalar[] = [];
    for (let i = 0; i < edit.rows.size; i++) {
      signal.throwIfAborted();
      if (!selected(i)) continue;
      ids.push(edit.layer.featureIds[i]);
      values.push(expression(i));
    }
    return writeColumn(edit, field, ids, values, type);
  };
}

function filter(edit: ColumnEdit, opts: Record<string, unknown>): RowProjection {
  const invert = optionalFlag(opts.invert);
  const removeEmpty = optionalFlag(opts.removeEmpty);
  if (opts.where === undefined && (!removeEmpty || invert))
    invalid('Provide a predicate or remove empty geometries');
  const matches = where(edit.rows, opts.where);
  return (signal) => {
    const changes: Change[] = [];
    for (let row = 0; row < edit.rows.size; row++) {
      signal.throwIfAborted();
      if (matches(row) !== invert && !(removeEmpty && empty(edit.layer, row))) continue;
      changes.push({
        type: 'feature.delete',
        target: { ...edit.target, featureId: edit.layer.featureIds[row] },
      });
    }
    return changes;
  };
}

function keep(edit: ColumnEdit, opts: Record<string, unknown>): RowProjection {
  const invert = optionalFlag(opts.invert);
  const fields = new Set(fieldList(edit.rows, opts.fields));
  const changes: Change[] = [];
  for (const name of edit.rows.names) {
    if (fields.has(name) === invert)
      changes.push({ type: 'field.remove', target: edit.target, name });
  }
  return () => changes;
}
type EditPlanner = (
  ctx: AnalysisContext,
  item: LocatedLayer,
  output: OutputPolicy,
  rebuild?: boolean,
  read?: LocatedLayer,
) => OperationResources;
type ApplyChanges = (
  ctx: AnalysisContext,
  execution: Execution,
  signal: AbortSignal,
  changes: Change[],
) => Promise<CommitOutcome>;

export interface Prepared<T> {
  readonly read?: LocatedLayer;
  readonly bytes?: number;
  compute(signal: AbortSignal): { changes: Change[]; summarize: (commit: CommitOutcome) => T };
}

type Compute = (edit: ColumnEdit, options: Record<string, unknown>) => RowProjection;

const fieldName = { type: 'string', minLength: 1 };
const fields = { type: 'array', minItems: 1, uniqueItems: true, items: fieldName };
const flag = { type: 'boolean' };
const expression = {
  description: 'Finite scalar literal or tagged row expression',
  type: ['number', 'boolean', 'string', 'null', 'array'],
  maxItems: 4,
};
const layer = {
  type: 'object',
  additionalProperties: false,
  required: ['sourceId', 'dataLayerId'],
  properties: { sourceId: fieldName, dataLayerId: fieldName },
};

export function registerFieldOperations(
  registry: OperationRegistry<AnalysisContext>,
  planEdit: EditPlanner,
  apply: ApplyChanges,
) {
  function register<T>(
    id: string,
    title: string,
    options: Record<string, unknown>,
    required: string[],
    prepare: (edit: ColumnEdit, args: Record<string, unknown>, ctx: AnalysisContext) => Prepared<T>,
  ) {
    const keys = ['layer', ...Object.keys(options)];

    return registry.register({
      id,
      title,
      version: 1,
      effects: ['read', 'edit'],
      schema: {
        type: 'object',
        required: ['layer', ...required],
        additionalProperties: false,
        properties: { layer, ...options },
      },
      validate(value, ctx) {
        const args = object(value, keys);
        const item = resolve(ctx, object(args.layer, ['sourceId', 'dataLayerId']));
        const edit = {
          layer: item.layer,
          rows: layerRows(item),
          target: { sourceId: item.layer.sourceId, dataLayerId: item.layer.id },
        };
        return { item, work: prepare(edit, args, ctx) };
      },
      plan({ item, work }, ctx, output) {
        const rebuild =
          id === 'features.filter' &&
          (item.layer.geometry_type === 'polygon' || item.layer.geometry_type === 'polyline');
        const scoped = planEdit(ctx, item, output, rebuild, work.read);
        return { ...scoped, bytes: (scoped.bytes ?? 0) + (work.bytes ?? 0) };
      },
      run(ctx, { work }, signal, execution) {
        return withLease(ctx, execution.plan, async () => {
          signal.throwIfAborted();
          const { changes, summarize } = work.compute(signal);
          const commit = await apply(ctx, execution, signal, changes);
          return summarize(commit);
        });
      },
    });
  }
  function edit(compute: Compute) {
    return (selection: ColumnEdit, args: Record<string, unknown>): Prepared<CommitOutcome> => {
      const make = compute(selection, args);
      return { compute: (signal) => ({ changes: make(signal), summarize: (commit) => commit }) };
    };
  }
  return [
    register(
      'fields.calculate',
      'Calculate a typed column',
      {
        field: fieldName,
        type: { enum: ['string', 'boolean', 'int32', 'float64'] },
        expression,
        where: expression,
      },
      ['field', 'expression'],
      edit(calculate),
    ),
    register(
      'features.filter',
      'Retain matching features',
      { where: expression, invert: flag, removeEmpty: flag },
      [],
      edit(filter),
    ),
    register(
      'fields.fill',
      'Fill polygon labels from shared boundaries',
      { field: fieldName, weightField: fieldName, contiguous: flag },
      ['field'],
      planFill,
    ),
    register(
      'fields.join',
      'Join typed records by an exact key',
      {
        from: {
          oneOf: [
            layer,
            {
              type: 'object',
              additionalProperties: false,
              required: ['rows'],
              properties: {
                rows: {
                  type: 'array',
                  minItems: 1,
                  maxItems: 100000,
                  items: {
                    type: 'object',
                    additionalProperties: { type: ['string', 'number', 'boolean', 'null'] },
                  },
                },
              },
            },
          ],
        },
        keys: { type: 'array', minItems: 2, maxItems: 2, items: fieldName },
        fields,
        prefix: { type: 'string' },
        where: expression,
        aggregate: {
          type: 'object',
          minProperties: 1,
          additionalProperties: {
            type: 'object',
            required: ['op'],
            additionalProperties: false,
            properties: {
              op: { enum: ['count', 'sum', 'mean', 'first', 'last', 'max', 'min'] },
              field: fieldName,
            },
          },
        },
      },
      ['from', 'keys'],
      planJoin,
    ),
    register(
      'features.classify',
      'Classify a field and apply a palette',
      {
        field: fieldName,
        method: { enum: ['quantile', 'equal-interval', 'nice', 'categorical'] },
        colors: { type: 'array', minItems: 1, maxItems: 1024, items: fieldName },
        classes: { type: 'integer', minimum: 2, maximum: 1024 },
        breaks: { type: 'array', items: { type: 'number' } },
        categories: { type: 'array', items: { type: ['string', 'number', 'boolean'] } },
        nullValue: fieldName,
        otherColor: fieldName,
        saveAs: fieldName,
        invert: flag,
      },
      ['field', 'method', 'colors'],
      planClassification,
    ),
    register(
      'fields.keep',
      'Keep or remove literal columns',
      { fields, invert: flag },
      ['fields'],
      edit(keep),
    ),
  ];
}
