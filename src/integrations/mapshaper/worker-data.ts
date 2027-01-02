// Budgeting uses the codec's chunk sizes before the optional Mapshaper adapter loads.
export const ARRAY_CHUNK_LENGTH = 2048;
export const ARRAY_CHUNK_THRESHOLD = 4096;

export function isWorkerRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function ownWorkerField(value: object, key: string | number): unknown {
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

export function workerDataByteBound(
  value: unknown,
  limit = 2 * 1024 ** 3,
  encoding: 'binary' | 'page' = 'binary',
): number {
  // Tagged JSON can escape a UTF-16 code unit as six ASCII bytes.
  const textWidth = encoding === 'page' ? 6 : 3;
  let bytes = 1024 ** 2;
  const ancestors = new Set<object>();
  const visit = (item: unknown, pathBytes: number, depth: number): void => {
    if (bytes >= limit) return;
    if (depth > 128) throw new RangeError('Worker binary data exceeds maximum depth');
    if (item instanceof Date) {
      bytes += pathBytes + 128;
      return;
    }
    if (ArrayBuffer.isView(item) || item instanceof ArrayBuffer) {
      bytes += item.byteLength + pathBytes + 512;
      return;
    }
    if (typeof item === 'string') {
      bytes += item.length * textWidth + 8;
      return;
    }
    if (typeof item === 'bigint') {
      bytes += pathBytes + 128 + item.toString().length;
      return;
    }
    if (typeof item === 'function' || typeof item === 'symbol')
      throw new TypeError('Unsupported Worker binary value');
    if (!item || typeof item !== 'object') {
      bytes += encoding === 'page' ? 32 : 9;
      return;
    }
    if (ancestors.has(item)) throw new TypeError('Cyclic Worker binary data is unsupported');
    const array = Array.isArray(item);
    if (!array && !isWorkerRecord(item)) throw new TypeError('Unsupported Worker binary object');
    ancestors.add(item);
    bytes += 16;
    try {
      const inspect = (key: string, nextPath: number) => {
        const field = Object.getOwnPropertyDescriptor(item, key);
        if (!field) {
          bytes += 9;
          return;
        }
        if (!('value' in field))
          throw new TypeError('Worker binary data must not contain accessors');
        visit(field.value, nextPath, depth + 1);
      };
      if (array) {
        if (item.length > ARRAY_CHUNK_THRESHOLD)
          bytes += Math.ceil(item.length / ARRAY_CHUNK_LENGTH) * 128 + pathBytes + 128;
        for (let i = 0; i < item.length && bytes < limit; i++) inspect(String(i), pathBytes + 9);
      } else {
        for (const key of Object.keys(item)) {
          if (bytes >= limit) break;
          const cost = key.length * textWidth + 12;
          bytes += cost;
          inspect(key, pathBytes + cost);
        }
      }
    } finally {
      ancestors.delete(item);
    }
  };
  visit(value, 0, 0);
  return Math.min(limit, bytes);
}
