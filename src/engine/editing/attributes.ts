import type { DataLayer, DataTable, FeatureId, FieldSchema } from '../../domain/data/dataset';
import type { FeatureRef } from '../../domain/data/references';
import { createDataTable, inferFields } from '../../domain/data/table';
import { validateFields } from '../../domain/data/validate';
import type { Change } from '../../domain/edit/changes';
import { EmapError } from '../../shared/emap-error';
import { sameValue } from '../../domain/data/values';
import { locateRow } from '../workspace/layers';

type AttributeChange = Extract<
  Change,
  {
    type:
      | 'attribute.update'
      | 'attribute.column'
      | 'field.add'
      | 'field.remove'
      | 'field.rename'
      | 'layer.rename';
  }
>;
type Row = Record<string, unknown>;
function invalid(message: string): never {
  throw new EmapError('INVALID_INPUT', message);
}
function checkName(name: string) {
  if (typeof name !== 'string' || !name.trim()) invalid('A field must have a nonempty name');
}

export function planFieldRename(schema: readonly FieldSchema[], input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('Expected field names');
  const entries: [string, unknown][] = Object.entries(input);
  if (!entries.length) invalid('Expected at least one field name');
  const names = new Set(schema.map((field) => field.name));
  const mapping = new Map<string, string>();
  for (const [from, to] of entries) {
    if (!names.has(from)) invalid('Unknown rename field');
    if (typeof to !== 'string' || !to.trim()) invalid('Expected a nonempty field name');
    if (from !== to) mapping.set(from, to);
  }
  const final = new Set(schema.map((field) => mapping.get(field.name) ?? field.name));
  if (final.size !== schema.length) invalid('Renamed fields must be distinct');
  return mapping;
}

function editSchema(
  rows: Row[],
  fields: FieldSchema[],
  change: Exclude<
    AttributeChange,
    { type: 'attribute.update' | 'attribute.column' | 'layer.rename' }
  >,
) {
  if (change.type === 'field.add') {
    const { field } = change;
    checkName(field.name);
    if (fields.some((candidate) => candidate.name === field.name))
      invalid('The field already exists');
    fields.push(field);
    if (field.defaultValue !== undefined) {
      for (let i = 0; i < rows.length; i++)
        rows[i] = { ...rows[i], [field.name]: structuredClone(field.defaultValue) };
    }
    return true;
  }
  if (change.type === 'field.rename') {
    const mapping = planFieldRename(fields, change.fields);
    if (!mapping.size) return false;
    for (let i = 0; i < fields.length; i++) {
      const next = mapping.get(fields[i].name);
      if (next !== undefined) fields[i] = { ...fields[i], name: next };
    }
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const keys = Object.keys(row);
      if (!keys.some((key) => mapping.has(key))) continue;
      rows[i] = Object.fromEntries(
        keys.map((key) => {
          const next = mapping.get(key) ?? key;
          if (next !== key && Object.hasOwn(row, next) && !mapping.has(next))
            invalid('The field already exists in a record');
          return [next, row[key]];
        }),
      );
    }
    return true;
  }
  const index = fields.findIndex((field) => field.name === change.name);
  if (index === -1) invalid('The field does not exist');
  fields.splice(index, 1);
  for (let i = 0; i < rows.length; i++) {
    if (!Object.hasOwn(rows[i], change.name)) continue;
    const row = { ...rows[i] };
    delete row[change.name];
    rows[i] = row;
  }
  return true;
}

interface EditResult {
  layer: DataLayer;
  features: FeatureRef[];
  schema: boolean;
  metadata: boolean;
}

/** A private write set for one transaction, discarded in full if a step fails. */
export class AttributeEdits {
  readonly #originals = new WeakMap<DataTable, Row[]>();

  apply(
    layer: DataLayer,
    change: Exclude<AttributeChange, { type: 'layer.rename' }>,
  ): (EditResult & { layer: DataLayer & { data: NonNullable<DataLayer['data']> } }) | undefined;
  apply(layer: DataLayer, change: AttributeChange): EditResult | undefined;
  apply(layer: DataLayer, change: AttributeChange): EditResult | undefined {
    if (change.type === 'layer.rename') {
      if (typeof change.name !== 'string' || !change.name.trim())
        invalid('A layer must have a nonempty name');
      if (change.name === layer.name) return;
      return {
        layer: { ...layer, name: change.name },
        features: [],
        schema: false,
        metadata: true,
      };
    }
    const records = layer.data?.getRecords();
    const original = layer.data && this.#originals.get(layer.data);
    const rows = records
      ? original
        ? records
        : records.slice()
      : Array.from({ length: layer.featureIds.length }, (): Row => ({}));
    const schema = change.type !== 'attribute.update' && change.type !== 'attribute.column';
    const fields = layer.fields
      ? schema
        ? layer.fields.slice()
        : layer.fields
      : inferFields(rows);
    const features: FeatureRef[] = [];
    if (!schema) {
      const known = new Set(fields.map((field) => field.name));
      const changed: Row[] = [];
      const apply = (id: FeatureId, set: Readonly<Row>, unset: readonly string[]) => {
        const row = locateRow(layer.featureIds, id);
        const current = rows[row];
        let dirty = false;
        for (const key of Object.keys(set)) {
          if (!known.has(key)) invalid('Add the field before setting a value');
          dirty ||= !Object.hasOwn(current, key) || !sameValue(current[key], set[key]);
        }
        for (const key of unset) {
          if (Object.hasOwn(set, key) || !known.has(key))
            invalid('Expected distinct, declared properties');
          dirty ||= Object.hasOwn(current, key);
        }
        if (!dirty) return;
        const next =
          original && original[row] !== current
            ? Object.defineProperties(current, Object.getOwnPropertyDescriptors(set))
            : { ...current, ...set };
        for (const key of unset) delete next[key];
        rows[row] = next;
        changed.push(next);
        features.push({ sourceId: layer.sourceId, dataLayerId: layer.id, featureId: id });
      };
      if (change.type === 'attribute.update')
        apply(change.target.featureId, change.set, change.unset ?? []);
      else {
        const { field, values, ids, nulls } = change;
        if (
          values.length !== ids.length ||
          new Set(ids).size !== ids.length ||
          (nulls && nulls.length !== Math.ceil(ids.length / 8))
        )
          invalid('Misaligned attribute column');
        for (let i = 0; i < ids.length; i++) {
          const value = nulls && nulls[i >>> 3] & (1 << (i & 7)) ? null : values[i];
          apply(ids[i], { [field]: value }, []);
        }
      }
      if (!changed.length) return;
      validateFields(fields, changed);
    } else {
      if (!editSchema(rows, fields, change)) return;
      validateFields(fields, rows);
    }
    const data = original && layer.data ? layer.data : createDataTable(rows);
    if (!original) this.#originals.set(data, records ?? []);
    return {
      layer: { ...layer, data, fields },
      features,
      schema,
      metadata: false,
    };
  }
}
