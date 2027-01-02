import { tableToIPC, type Table } from 'apache-arrow';

/** Even a zero-row table has a schema. Mixed Arrow instances can emit no IPC at all. */
export function encodeArrowIPC(table: Table, format: 'file' | 'stream'): Uint8Array {
  const bytes = tableToIPC(table, format);
  if (!bytes.byteLength)
    throw new TypeError(
      'Cannot encode Arrow table. Use a single apache-arrow instance or transfer IPC bytes.',
    );
  return bytes;
}
