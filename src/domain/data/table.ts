import { awaitWithSignal } from '../../shared/await-with-signal';
import { isBinary, isDate } from './values';
import type { TableProvider } from './adapters';
import type { DataLayer, DataTable, FieldSchema, FieldType } from './dataset';

type Row = Record<string, unknown>;

const drafts = new WeakSet<DataTable>();

function fieldNames(rows: Row[]) {
  const names = new Set<string>();
  for (const row of rows) for (const name of Object.keys(row)) names.add(name);
  return [...names];
}

/** Private staging reader. The workspace binds the table provider before publication. */
export function createDataTable(rows: Row[]): DataTable {
  const draft = {
    size: () => rows.length,
    getRecords: () => rows,
    getRecordAt: (index: number) => rows[index],
    getFields: () => fieldNames(rows),
  };
  drafts.add(draft);
  return draft;
}

type TableFactory = (records: Row[]) => DataTable;

export function createTableProvider(fetch: () => Promise<TableFactory>): TableProvider {
  const bound = new WeakMap<DataTable, { table: DataTable; schema?: FieldSchema[] }>();
  let pending: Promise<void> | undefined;
  let create: TableFactory | undefined;
  return {
    async load(signal) {
      signal?.throwIfAborted();
      pending ??= fetch()
        .then((factory) => {
          create = factory;
        })
        .catch((error: unknown) => {
          pending = undefined;
          throw error;
        });
      await (signal ? awaitWithSignal(pending, signal) : pending);
      signal?.throwIfAborted();
    },
    install(layers) {
      if (!create) return;
      for (let i = 0; i < layers.length; i++) {
        const layer = layers[i];
        if (!layer.data || !drafts.has(layer.data)) continue;
        const previous = bound.get(layer.data);
        if (previous && previous.schema === layer.fields) {
          layers[i] = { ...layer, data: previous.table };
          continue;
        }
        const rows = layer.data.getRecords();
        const data = create(rows);
        if (data.getRecords() !== rows || data.size() !== layer.featureIds.length)
          throw new RangeError('Table factory must retain aligned input records');
        const schema = layer.fields;
        // The native reader infers names from one row. A formal schema may be sparse or have no records.
        const declared = schema?.map((field) => field.name) ?? layer.data.getFields();
        const actual = data.getFields();
        if (
          actual.length !== declared.length ||
          actual.some((name, index) => name !== declared[index])
        )
          data.getFields = () => declared.slice();
        bound.set(layer.data, { table: data, schema });
        layers[i] = { ...layer, data };
      }
    },
  };
}

export async function bindTables(
  layers: DataLayer[],
  provider?: TableProvider,
  signal?: AbortSignal,
) {
  if (!provider || !layers.some((layer) => layer.data && drafts.has(layer.data))) return;
  await provider.load(signal);
  provider.install(layers);
}

function fieldType(value: unknown): FieldType {
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number')
    return Number.isInteger(value) && value >= -2147483648 && value <= 2147483647
      ? 'int32'
      : 'float64';
  if (typeof value === 'bigint') return 'int64';
  if (isDate(value)) return 'timestamp';
  if (isBinary(value)) return 'binary';
  return 'json';
}

export function inferFields(rows: Row[]): FieldSchema[] {
  const fields = new Map<string, FieldSchema & { count: number }>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    for (const name of Object.keys(row)) {
      const value = row[name];

      let field = fields.get(name);
      if (!field) {
        field = { name, type: 'unknown', nullable: i !== 0, count: 0 };
        fields.set(name, field);
      }
      field.count++;
      if (value === null || value === undefined) {
        field.nullable = true;
        continue;
      }
      const type = fieldType(value);
      if (field.type === 'unknown') field.type = type;
      else if (field.type !== type) {
        field.type =
          (field.type === 'float64' || field.type === 'int32') &&
          (type === 'int32' || type === 'float64')
            ? 'float64'
            : 'json';
      }
    }
  }
  return [...fields.values()].map(({ name, type, nullable, count }) => ({
    name,
    type,
    nullable: nullable || count !== rows.length,
  }));
}
