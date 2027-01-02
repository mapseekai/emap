import type { DataLayer, FeatureId, FieldSchema } from '../../../domain/data/dataset';
import type { RowScalar } from '../../../domain/operations/attributes';
import type { Change } from '../../../domain/edit/changes';
import type { SourceLayerRef } from '../../../domain/data/references';
import { invalid } from './scope';
import { assertField, type RowInput } from './row-expressions';

export interface ColumnEdit {
  readonly rows: RowInput;
  readonly layer: DataLayer;
  readonly target: SourceLayerRef;
}

export function fieldList(input: RowInput, value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > input.names.size)
    invalid('Expected a nonempty list of field names');
  const names = Array.from(value, (name: unknown) => assertField(input, name));
  if (new Set(names).size !== names.length) invalid('Expected distinct field names');
  return names;
}

function inferType(values: readonly RowScalar[]): FieldSchema['type'] {
  let type: FieldSchema['type'] = 'unknown';
  for (const value of values) {
    if (value === null) continue;
    const current =
      typeof value === 'number' ? 'float64' : typeof value === 'string' ? 'string' : 'boolean';
    if (type !== 'unknown' && type !== current) return 'json';
    type = current;
  }
  return type;
}

export function writeColumn(
  edit: ColumnEdit,
  field: string,
  ids: FeatureId[],
  values: RowScalar[],
  type?: FieldSchema['type'],
): Change[] {
  const { layer, target } = edit;
  const existing = layer.fields?.find((schema) => schema.name === field);
  const changes: Change[] = [];
  if (existing && type !== undefined && type !== existing.type)
    invalid('Cannot silently change a declared field type');
  if (!existing) {
    changes.push({
      type: 'field.add',
      target,
      field: { name: field, type: type ?? inferType(values), nullable: true },
    });
  }
  if (ids.length) changes.push({ type: 'attribute.column', target, ids, field, values });
  return changes;
}
