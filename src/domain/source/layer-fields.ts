import type {
  DataTable,
  DataTableRow,
  LayerFieldDefinition,
  MapshaperLayer,
} from '../../shared/types/mapshaper-types';

export type LayerFieldEntry = [name: string, field: LayerFieldDefinition | null];

const copiedFieldOrders = new WeakSet<DataTable<DataTableRow>>();
const renamedFieldLayers = new WeakMap<
  DataTable<DataTableRow>,
  { layer?: MapshaperLayer<DataTableRow> }
>();

function setTableFieldOrder(table: DataTable<DataTableRow>, fields: string[]): void {
  const order = fields.slice();
  const rowFields = () => Object.keys(table.getRecords?.().find((row) => row != null) ?? {});
  const original = new Set([...order, ...rowFields()]);
  table.getFields = () => order.concat(rowFields().filter((name) => !original.has(name)));
  copiedFieldOrders.add(table);
}

function recordFieldNames(table: DataTable<DataTableRow>): Set<string> {
  const names = new Set<string>();
  for (const row of table.getRecords?.() ?? []) {
    if (row != null) {
      for (const name of Object.keys(row)) names.add(name);
    }
  }
  return names;
}

export function setRenamedTableFieldOrder(
  table: DataTable<DataTableRow>,
  order: string[],
  layer?: MapshaperLayer<DataTableRow>,
): void {
  const state = { layer };
  const recorded = recordFieldNames(table);
  const typed = new Set(layer?.fields?.map((field) => field.name));
  const structural = order.filter((name) => !recorded.has(name) && !typed.has(name));
  renamedFieldLayers.set(table, state);
  table.getFields = () => {
    const present = recordFieldNames(table);
    for (const name of structural) present.add(name);
    const fields = new Set(state.layer?.fields?.map((field) => field.name));
    for (const name of order) {
      if (present.delete(name)) fields.add(name);
    }
    for (const name of present) fields.add(name);
    return [...fields];
  };
}

export function hasLayerFieldSchema(layer: MapshaperLayer): boolean {
  const { data } = layer;
  return (
    layer.fields !== undefined ||
    !!(data && (copiedFieldOrders.has(data) || renamedFieldLayers.has(data)))
  );
}

/** Structural tables can declare columns which are absent from every record. */
export function copyTableFieldOrder(
  source: DataTable<DataTableRow>,
  target: DataTable<DataTableRow>,
): void {
  const fields = source.getFields?.();
  if (!fields) return;
  const inferred = target.getFields?.();
  if (fields.length === inferred?.length && fields.every((name, i) => name === inferred[i])) return;
  if (renamedFieldLayers.has(source)) setRenamedTableFieldOrder(target, fields);
  else setTableFieldOrder(target, fields);
}

export function bindLayerFields(layer: MapshaperLayer<DataTableRow>): void {
  const table = layer.data;
  if (!table) return;
  const renamed = renamedFieldLayers.get(table);
  if (renamed) {
    renamed.layer = layer;
    return;
  }
  if (!layer.fields) return;
  table.getFields = () =>
    Array.from(
      new Set([
        ...(layer.fields ?? []).map((field) => field.name),
        ...Object.keys(table.getRecords?.().find((row) => row != null) ?? {}),
      ]),
    );
}

export function getLayerFieldEntries(layer: MapshaperLayer): LayerFieldEntry[] {
  return (layer.data?.getFields?.() ?? []).map((name) => [
    name,
    layer.fields?.find((field) => field.name === name) ?? null,
  ]);
}

export function applyLayerFieldEntries(
  layer: MapshaperLayer,
  entries: readonly LayerFieldEntry[],
): void {
  if (layer.fields) {
    layer.fields = entries.flatMap(([name, field]) => (field === null ? [] : [{ ...field, name }]));
  }
  const { data } = layer;
  if (data && renamedFieldLayers.has(data)) {
    setRenamedTableFieldOrder(
      data,
      entries.map(([name]) => name),
      layer,
    );
  } else if (layer.fields) {
    bindLayerFields(layer);
  } else if (data) {
    setTableFieldOrder(
      data,
      entries.map(([name]) => name),
    );
  }
}
