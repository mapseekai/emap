import { EmapError } from '../../shared/emap-error';

function fail(message: string): never {
  throw new EmapError('INVALID_INPUT', message);
}

const parsedRows = new WeakSet<readonly Record<string, unknown>[]>();

/** Only for private JSON.parse output, until the first staging lease. */
export function markParsedRows(rows: readonly Record<string, unknown>[]) {
  parsedRows.add(rows);
}

function measureRows(rows: readonly Record<string, unknown>[]): number {
  let bytes = 16 + rows.length * 24;
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      const field = row[key];
      bytes += 8 + key.length * 2;
      if (typeof field === 'string') bytes += field.length * 2;
      else if (field !== null && typeof field === 'object') bytes += storedBytes(field);
      else bytes += 8;
    }
  }
  return bytes;
}

/** Conservative payload estimate for detached records. JavaScript object headers vary by engine. */
export function storedBytes(value: unknown): number {
  if (Array.isArray(value) && parsedRows.delete(value)) return measureRows(value);
  const ancestors = new Set<object>();
  function measure(item: unknown): number {
    if (typeof item === 'string') return item.length * 2;
    if (typeof item === 'bigint') return 16;
    if (!item || typeof item !== 'object') return 8;
    if (ArrayBuffer.isView(item) || item instanceof ArrayBuffer)
      return item instanceof ArrayBuffer ? item.byteLength : item.buffer.byteLength;
    if (ancestors.has(item)) return fail('Cyclic source data');
    if (
      Array.isArray(item) &&
      item.length === 2 &&
      typeof item[0] === 'number' &&
      typeof item[1] === 'number'
    )
      return 32;
    ancestors.add(item);
    let bytes = 16;
    if (Array.isArray(item)) {
      for (const field of item) bytes += 8 + measure(field);
    } else {
      for (const key of Object.keys(item)) {
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        if (!descriptor || !('value' in descriptor)) fail('Expected stored source values');
        bytes += 8 + key.length * 2 + measure(descriptor.value);
      }
    }
    ancestors.delete(item);
    return bytes;
  }
  return measure(value);
}
