import { setRenamedTableFieldOrder } from './layer-fields';
import type { FieldRenamePlan } from '../../shared/types/mapshaper-commands';
import {
  readDataTableRows,
  type DataTable,
  type DataTableRow,
  type MapshaperDataset,
} from '../../shared/types/mapshaper-types';

export function readFieldRenameRows(dataset: MapshaperDataset, { layerIndex }: FieldRenamePlan) {
  const layer = dataset.layers[layerIndex];
  return layer.data ? readDataTableRows(layer.data, layer.shapes?.length ?? 0) : [];
}

export function renameFieldsInRows(
  rows: DataTableRow[],
  { columns }: FieldRenamePlan,
): DataTableRow[] {
  const bySource = new Map(columns.map((column, index) => [column.from, { ...column, index }]));
  return rows.map((row) => {
    if (row == null) return row;
    const present = Object.keys(row).map((key) => {
      const column = bySource.get(key);
      if (!column) throw new Error(`Field "${key}" changed before rename`);
      return column;
    });
    present.sort((a, b) => a.index - b.index);
    return Object.fromEntries(present.map(({ from, to }) => [to, row[from]]));
  });
}

export function installFieldRename<Dataset extends MapshaperDataset<DataTableRow>>(
  dataset: Dataset,
  { layerIndex, columns }: FieldRenamePlan,
  data: DataTable<DataTableRow>,
): Dataset {
  const layer = dataset.layers[layerIndex];
  const declared = new Map(layer.fields?.map((field) => [field.name, field]));
  const fields = layer.fields
    ? columns.flatMap(({ from, to }) => {
        const field = declared.get(from);
        return field ? [{ ...field, name: to }] : [];
      })
    : undefined;
  const updated = fields ? { ...layer, fields, data } : { ...layer, data };
  setRenamedTableFieldOrder(
    data,
    columns.map(({ to }) => to),
    updated,
  );
  dataset.layers[layerIndex] = updated;
  return dataset;
}
