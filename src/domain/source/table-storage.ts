import type { DataTable, DataTableRow } from '../../shared/types/mapshaper-types';

type NativeTableRecordStorage = (table: DataTable<DataTableRow>) => boolean;
let usesNativeRecordStorage: NativeTableRecordStorage | undefined;

export function registerNativeTableRecordStorage(resolve: NativeTableRecordStorage): void {
  usesNativeRecordStorage = resolve;
}

export function hasSharedTableRecords(table: DataTable<DataTableRow>): boolean {
  return (!table.getRecordAt && !table.size) || (usesNativeRecordStorage?.(table) ?? false);
}
