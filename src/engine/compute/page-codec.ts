import type { DatasetFrame } from './exchange';
import { isDate } from '../../domain/data/values';

const constructors = { Uint8Array, Uint32Array, Int32Array, Float64Array };
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** Length-prefixed tagged metadata followed by the exact, owned column spans. */
export function encodePage(frame: unknown) {
  const blobs: Uint8Array[] = [];
  let size = 0;
  function pack(value: unknown): unknown {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return value;
    if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'undefined')
      return [typeof value, Object.is(value, -0) ? '-0' : String(value)];
    if (isDate(value)) return ['date', value.toISOString()];
    if (ArrayBuffer.isView(value)) {
      const type = value.constructor.name;
      if (!Object.hasOwn(constructors, type)) throw new Error('Unsupported frame column ' + type);
      const offset = size;
      blobs.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
      size += value.byteLength;
      return [type, offset, value.byteLength];
    }
    if (Array.isArray(value)) {
      const items = new Array<unknown>(value.length);
      for (let i = 0; i < value.length; ++i)
        items[i] = Object.hasOwn(value, i) ? pack(value[i]) : ['hole'];
      return ['array', items];
    }
    if (
      typeof value === 'object' &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    )
      return ['object', Object.entries(value).map(([key, entry]) => [key, pack(entry)])];
    throw new TypeError('Unsupported frame value');
  }
  const metadata = encoder.encode(JSON.stringify(pack(frame)));
  const result = new Uint8Array(4 + metadata.length + size);
  new DataView(result.buffer).setUint32(0, metadata.length, true);
  result.set(metadata, 4);
  let cursor = 4 + metadata.length;
  for (const blob of blobs) {
    result.set(blob, cursor);
    cursor += blob.length;
  }
  return result;
}

function elements(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error('Expected a frame list');
  return value;
}

export function decodePage(bytes: Uint8Array): unknown {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 4)
    throw new Error('Invalid frame bytes');
  const end = 4 + new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
  if (end > bytes.byteLength) throw new Error('Truncated checkpoint');
  let cursor = end;
  function unpack(value: unknown): unknown {
    if (!Array.isArray(value)) return value;
    const [tag, payload, length] = elements(value);
    if (typeof tag !== 'string') throw new Error('Invalid frame value tag');
    if (['date', 'bigint', 'number'].includes(tag) && typeof payload !== 'string')
      throw new Error('Malformed scalar value');
    switch (tag) {
      case 'date':
        return new Date(String(payload));
      case 'undefined':
        return undefined;
      case 'number':
        return Number(payload);
      case 'bigint':
        return BigInt(String(payload));
      case 'array': {
        const entries = elements(payload);
        const result = new Array<unknown>(entries.length);
        for (let i = 0; i < entries.length; ++i) {
          const entry = entries[i];
          if (Array.isArray(entry) && entry.length === 1 && entry[0] === 'hole') continue;
          result[i] = unpack(entry);
        }
        return result;
      }
      case 'object':
        return Object.fromEntries(
          elements(payload).map((item) => {
            const [key, child] = elements(item);
            if (typeof key !== 'string') throw new Error('Invalid frame property');
            return [key, unpack(child)] as const;
          }),
        );
      default: {
        if (
          !Object.hasOwn(constructors, tag) ||
          typeof length !== 'number' ||
          !Number.isSafeInteger(length) ||
          length < 0 ||
          payload !== cursor - end ||
          cursor + length > bytes.length
        )
          throw new Error('Invalid typed column');
        const type = constructors[tag as keyof typeof constructors];
        const start = cursor;
        cursor += length;
        return new type(Uint8Array.from(bytes.subarray(start, cursor)).buffer);
      }
    }
  }
  const frame = unpack(JSON.parse(decoder.decode(bytes.subarray(4, end))));
  if (cursor !== bytes.length) throw new Error('Invalid frame trailer');
  return frame;
}

export function decodeDatasetFrame(bytes: Uint8Array): DatasetFrame {
  const frame = decodePage(bytes);
  if (!frame || typeof frame !== 'object' || !('kind' in frame))
    throw new Error('Invalid checkpoint payload');
  return frame as DatasetFrame;
}
