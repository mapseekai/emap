import type { FeatureId } from '../../../domain/data/dataset';
import type { JoinReduction, JoinReport, RowScalar } from '../../../domain/operations/attributes';
import type { Change } from '../../../domain/edit/changes';
import { fieldList, writeColumn, type ColumnEdit } from './column-writes';
import type { Prepared } from './columns';
import {
  layerRows,
  readCell,
  assertField,
  numeric,
  scalar,
  where,
  type DataRow,
  type RowInput,
} from './row-expressions';
import { object, resolve, text, invalid, type AnalysisContext } from './scope';

type MatchKey = NonNullable<RowScalar>;
function donor(value: unknown, context: AnalysisContext) {
  const input = object(value);
  if (!Object.hasOwn(input, 'rows')) {
    const rowset = layerRows(resolve(context, object(value, ['sourceId', 'dataLayerId'])));
    return { rowset, bytes: 0 };
  }
  const { rows } = object(input, ['rows']);
  if (!Array.isArray(rows) || !rows.length || rows.length > 100_000)
    invalid('Inline table must have 1–100000 rows');
  const names = new Set<string>();
  const table: DataRow[] = [];
  let bytes = rows.length * 24;
  let cells = 0;
  for (const value of rows) {
    const row = object(value);
    for (const field of Object.keys(row)) {
      names.add(text(field));
      if (++cells > 1_000_000 || names.size > 1024) invalid('Inline table is too wide');
      const item = scalar(row[field]);
      bytes += field.length * 2 + 32 + (typeof item === 'string' ? item.length * 2 : 0);
    }
    table.push(row);
  }
  const rowset: RowInput = { record: (index) => table[index], names, size: rows.length };
  return { rowset, bytes };
}

function reducer(input: RowInput, raw: unknown): JoinReduction {
  const value = object(raw, ['op', 'field']);
  const op = value.op;
  if (op === 'count') {
    if (Object.hasOwn(value, 'field')) invalid('Count takes no field');
    return { op };
  }
  if (
    op !== 'first' &&
    op !== 'last' &&
    op !== 'mean' &&
    op !== 'sum' &&
    op !== 'min' &&
    op !== 'max'
  )
    invalid('Invalid join reducer');
  return { op, field: assertField(input, value.field) };
}
function summarize(op: JoinReduction, input: RowInput, indices: readonly number[]) {
  if (op.op === 'count') return indices.length;
  let count = 0,
    total = 0;
  let best: RowScalar = null;
  for (const row of indices) {
    const value = scalar(readCell(input.record(row), op.field));
    if (value === null) continue;
    if (op.op === 'first') return value;
    if (op.op === 'last') {
      best = value;
      continue;
    }
    const n = numeric(value);
    if (op.op === 'sum' || op.op === 'mean') total = numeric(total + n);
    else if (best === null || (op.op === 'min' ? n < numeric(best) : n > numeric(best))) best = n;
    count++;
  }
  if (op.op === 'sum') return count ? total : null;
  if (op.op === 'mean') return count ? total / count : null;
  return best;
}
interface OutputColumn {
  readonly name: string;
  readonly expression: JoinReduction;
}
function projections(
  source: RowInput,
  target: RowInput,
  key: string,
  args: Record<string, unknown>,
) {
  const prefix = args.prefix === undefined ? '' : args.prefix;
  if (typeof prefix !== 'string') invalid('Expected an attribute prefix');
  const fields =
    args.fields === undefined
      ? args.aggregate === undefined
        ? [...source.names].filter((name) => name !== key)
        : []
      : fieldList(source, args.fields);
  const names = new Set(target.names);
  const columns: OutputColumn[] = [];
  function add(name: string, expression: JoinReduction) {
    if (names.has(name)) invalid('Joined field already exists: ' + name);
    names.add(name);
    columns.push({ name, expression });
  }
  for (const field of fields) add(prefix + field, { op: 'first', field });
  if (args.aggregate !== undefined) {
    const aggregate = Object.entries(object(args.aggregate));
    if (!aggregate.length) invalid('Expected named reductions');
    for (const [name, value] of aggregate) add(text(name), reducer(source, value));
  }
  if (columns.length === 0 || columns.length > 1024) invalid('Select one to 1024 output columns');
  return columns;
}

export function planJoin(
  edit: ColumnEdit,
  options: Record<string, unknown>,
  context: AnalysisContext,
): Prepared<JoinReport> {
  const { rowset, bytes } = donor(options.from, context);
  const { keys } = options;
  if (!Array.isArray(keys) || keys.length !== 2) invalid('Expected target and source fields');
  const local = assertField(edit.rows, keys[0]),
    foreign = assertField(rowset, keys[1]);
  const filter = where(rowset, options.where);
  const fields = projections(rowset, edit.rows, foreign, options);
  const reduce = options.aggregate !== undefined;
  const count = edit.rows.size;
  return {
    read: rowset.location,
    bytes: bytes + rowset.size * 40 + count * (32 + fields.length * 24),
    compute(signal) {
      const groups = new Map<MatchKey, number[]>();
      for (let i = 0; i < rowset.size; i++) {
        signal.throwIfAborted();
        if (!filter(i)) continue;
        const key = scalar(readCell(rowset.record(i), foreign));
        if (key === null) continue;
        const group = groups.get(key);
        if (!group) groups.set(key, [i]);
        else if (reduce) group.push(i);
      }
      const used = new Uint8Array(rowset.size);
      const matches = new Map<MatchKey, RowScalar[]>();
      const ids = Array.from(edit.layer.featureIds);
      const unmatchedIds: FeatureId[] = [];
      const none = fields.map((column) => (column.expression.op === 'count' ? 0 : null));
      const records: RowScalar[][] = [];
      for (let row = 0; row < count; row++) {
        signal.throwIfAborted();
        const key = scalar(readCell(edit.rows.record(row), local));
        const indices = key === null ? undefined : groups.get(key);
        if (key === null || !indices) {
          unmatchedIds.push(ids[row]);
          records.push(none);
          continue;
        }
        let cells = matches.get(key);
        if (!cells) {
          for (const item of indices) used[item] = 1;
          cells = fields.map((column) => summarize(column.expression, rowset, indices));
          matches.set(key, cells);
        }
        records.push(cells);
      }
      const unusedRows: number[] = [];
      for (let i = 0; i < used.length; i++) if (!used[i]) unusedRows.push(i);
      const changes: Change[] = [];
      for (const [column, planned] of fields.entries()) {
        signal.throwIfAborted();
        changes.push(
          ...writeColumn(
            edit,
            planned.name,
            ids,
            records.map((record) => record[column]),
          ),
        );
      }
      return {
        changes,
        summarize: (commit) => ({
          commit,
          matched: count - unmatchedIds.length,
          unmatchedIds,
          unusedRows,
        }),
      };
    },
  };
}
