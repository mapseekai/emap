import type { RowScalar } from '../../../domain/operations/attributes';
import type { DataLayer } from '../../../domain/data/dataset';
import { readPart, ringArea } from '../../../domain/data/geometry';
import type { LocatedLayer } from '../../workspace/layers';
import { invalid, text } from './scope';

export type DataRow = Readonly<Record<string, unknown>>;
export interface RowInput {
  readonly names: ReadonlySet<string>;
  readonly size: number;
  readonly record: (row: number) => DataRow | undefined;
  readonly location?: LocatedLayer;
}
export type RowReader = (row: number) => RowScalar;

export function layerRows(location: LocatedLayer): RowInput {
  const { layer } = location;
  return {
    location,
    size: layer.featureIds.length,
    names: new Set(layer.fields?.map((field) => field.name) ?? []),
    record: (row) => layer.data?.getRecordAt(row),
  };
}
export function readCell(record: DataRow | undefined, name: string) {
  return record && Object.hasOwn(record, name) ? (record[name] ?? null) : null;
}

export function assertField(input: RowInput, key: unknown) {
  const name = text(key);
  if (!input.names.has(name)) invalid('Unknown field ' + name);
  return name;
}
export function scalar(value: unknown): RowScalar {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  invalid('Expected a finite scalar');
}
export function numeric(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid('Expected a finite number');
  return value;
}
function string(value: unknown) {
  if (typeof value !== 'string') invalid('Expected a string operand');
  return value;
}
function boolean(value: unknown) {
  if (typeof value !== 'boolean') invalid('Predicate must return a boolean');
  return value;
}
export function optionalFlag(value: unknown) {
  return value === undefined ? false : boolean(value);
}
export function empty(layer: DataLayer, index: number) {
  const offsets = layer.shapes?.featureOffsets;
  return !offsets || offsets[index] === offsets[index + 1];
}

function measurement(input: RowInput, metric: string): RowReader {
  const location = input.location;
  if (!location) invalid('A measure needs native geometry');
  const { dataset, layer } = location;
  if (
    (layer.geometry_type !== 'polygon' && layer.geometry_type !== 'polyline') ||
    (metric === 'area' && layer.geometry_type !== 'polygon')
  )
    invalid('Expected a path layer compatible with the measure');
  const offsets = layer.shapes.featureOffsets;
  return (row) => {
    if (empty(layer, row)) return null;
    if (!dataset.arcs) invalid('Missing path storage');
    let result = 0;
    for (let part = offsets[row]; part < offsets[row + 1]; part++) {
      const path = readPart(dataset.arcs, layer.shapes, part);
      if (metric === 'area') result += ringArea(path);
      else
        for (let i = 1; i < path.length; i++)
          result += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
    }
    return numeric(Math.abs(result));
  };
}

function binary(op: string, left: RowScalar, right: RowScalar): RowScalar {
  if (op === '==') return left === right;
  if (op === '!=') return left !== right;
  if (left === null || right === null) return null;
  if (op === 'concat') {
    const a = String(left),
      b = String(right);
    if (a.length + b.length > 65536) invalid('Computed string is too long');
    return a + b;
  }
  if (op === '>' || op === '<' || op === '>=' || op === '<=') {
    if (
      !(
        (typeof left === 'string' && typeof right === 'string') ||
        (typeof left === 'number' && typeof right === 'number')
      )
    )
      invalid('Compare two numbers or two strings');
    if (op === '>') return left > right;
    if (op === '<') return left < right;
    if (op === '>=') return left >= right;
    return left <= right;
  }
  const a = numeric(left),
    b = numeric(right);
  switch (op) {
    case '+':
      return numeric(a + b);
    case '-':
      return numeric(a - b);
    case '*':
      return numeric(a * b);
    case '/':
      return numeric(a / b);
    case '%':
      return numeric(a % b);
    default:
      invalid('Unsupported binary operator');
  }
}
function unary(op: string, value: RowScalar): RowScalar {
  if (op === 'not') return !boolean(value);
  if (op === 'is-null') return value === null;
  if (value === null) return null;
  switch (op) {
    case 'abs':
      return Math.abs(numeric(value));
    case 'round':
      return Math.round(numeric(value));
    case 'lower':
      return string(value).toLowerCase();
    case 'upper':
      return string(value).toUpperCase();
    default:
      invalid('Unsupported unary operator');
  }
}
const arities = new Map<string, number>([
  ...['get', 'has', 'not', 'is-null', 'abs', 'round', 'lower', 'upper'].map(
    (op) => [op, 2] as const,
  ),
  ...['id', 'row', 'empty', 'area', 'length'].map((op) => [op, 1] as const),
  ...[
    '+',
    '-',
    '*',
    '/',
    '%',
    '==',
    '!=',
    '<',
    '>',
    '<=',
    '>=',
    'and',
    'or',
    'concat',
    'coalesce',
  ].map((op) => [op, 3] as const),
  ['case', 4],
]);

export function compileRow(input: RowInput, expression: unknown): RowReader {
  let nodes = 0;
  function visit(raw: unknown, level: number): RowReader {
    if (++nodes > 128 || level > 16) invalid('Expected at most 128 expression nodes and 16 levels');
    if (!Array.isArray(raw)) {
      const value = scalar(raw);
      return () => value;
    }
    const tuple: readonly unknown[] = raw;
    if (!tuple.length || tuple.length > 4 || Object.keys(tuple).length !== tuple.length)
      invalid('Expected a dense expression tuple');
    for (let i = 0; i < tuple.length; i++) if (!Object.hasOwn(tuple, i)) invalid('Missing operand');
    const op = text(tuple[0]);
    if (arities.get(op) !== tuple.length) invalid('Unknown operator or invalid argument count');
    if (op === 'get' || op === 'has') {
      const key = assertField(input, tuple[1]);
      if (op === 'get') return (row) => scalar(readCell(input.record(row), key));
      return (row) => Object.hasOwn(input.record(row) ?? {}, key);
    }
    if (op === 'row') return (row) => row;
    if (op === 'id') return (row) => input.location?.layer.featureIds[row] ?? row;
    if (op === 'area' || op === 'length') return measurement(input, op);
    if (op === 'empty') {
      const layer = input.location?.layer;
      if (!layer) invalid('No geometry in an inline table');
      return (row) => empty(layer, row);
    }
    const first = visit(tuple[1], level + 1);
    if (tuple.length === 2) return (row) => unary(op, first(row));
    const second = visit(tuple[2], level + 1);
    if (op === 'and') return (row) => boolean(first(row)) && boolean(second(row));
    if (op === 'or') return (row) => boolean(first(row)) || boolean(second(row));
    if (op === 'coalesce') return (row) => first(row) ?? second(row);
    if (op === 'case') {
      const last = visit(tuple[3], level + 1);
      return (row) => (boolean(first(row)) ? second(row) : last(row));
    }
    return (row) => binary(op, first(row), second(row));
  }
  return visit(expression, 1);
}
export function where(input: RowInput, test: unknown) {
  if (test === undefined) return () => true;
  const matches = compileRow(input, test);
  return (row: number) => boolean(matches(row));
}
