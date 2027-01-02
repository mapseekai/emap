import type { JsonData } from '../../domain/snapshots/workspace';
import { isBinary, isDate } from '../../domain/data/values';
import type { ArcCollection, PathShapes, PointShapes } from '../../domain/data/dataset';
import { createArcCollection } from '../../domain/data/arcs';
import { EmapError } from '../../shared/emap-error';

type Column = Uint32Array | Int32Array | Float64Array;

const MAGIC = 0x454d4101;
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

function swap(bytes: Uint8Array, width: number) {
  for (let i = 0; i < bytes.length; i += width) bytes.subarray(i, i + width).reverse();
}

function encode(columns: readonly Column[]) {
  let size = 8 + columns.length * 8;
  for (const column of columns) size += Math.ceil(column.byteLength / 8) * 8;
  const result = new Uint8Array(size);
  const header = new DataView(result.buffer);
  header.setUint32(0, MAGIC, true);
  header.setUint32(4, columns.length, true);
  let offset = 8 + columns.length * 8;
  for (const [index, column] of columns.entries()) {
    header.setUint32(8 + index * 8, offset, true);
    header.setUint32(12 + index * 8, column.length, true);
    result.set(new Uint8Array(column.buffer, column.byteOffset, column.byteLength), offset);
    if (!LITTLE_ENDIAN)
      swap(result.subarray(offset, offset + column.byteLength), column.BYTES_PER_ELEMENT);
    offset += Math.ceil(column.byteLength / 8) * 8;
  }
  return result;
}

function columns(input: Uint8Array, expected: readonly number[]) {
  const bytes = input.byteOffset % 8 ? input.slice() : input;
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = header.getUint32(4, true);
  if (header.getUint32(0, true) !== MAGIC || !expected.includes(count)) {
    throw new EmapError('INVALID_INPUT', 'Unknown column format or version');
  }
  let offset = 8 + count * 8;
  let index = 0;
  function read<T extends Column>(Type: {
    new (buffer: ArrayBufferLike, offset: number, length: number): T;
    BYTES_PER_ELEMENT: number;
  }) {
    const start = header.getUint32(8 + index * 8, true);
    const length = header.getUint32(12 + index * 8, true);
    const end = start + length * Type.BYTES_PER_ELEMENT;
    if (index >= count || start !== offset || end > bytes.length) {
      throw new EmapError('INVALID_INPUT', 'Invalid column offset or length');
    }
    if (!LITTLE_ENDIAN) swap(bytes.subarray(start, end), Type.BYTES_PER_ELEMENT);
    index++;
    offset = Math.ceil(end / 8) * 8;
    if (index === count && offset !== bytes.length)
      throw new EmapError('INVALID_INPUT', 'Unexpected column trailer');
    return new Type(bytes.buffer, bytes.byteOffset + start, length);
  }
  return { count, read };
}

export function encodeArcs(arcs: ArcCollection) {
  const { nn, xx, yy, zz } = arcs;
  return encode(zz ? [nn, xx, yy, zz] : [nn, xx, yy]);
}

export function decodeArcs(bytes: Uint8Array) {
  const { count, read } = columns(bytes, [3, 4]);
  return createArcCollection(
    read(Uint32Array),
    read(Float64Array),
    read(Float64Array),
    count === 4 ? read(Float64Array) : undefined,
  );
}

export function encodeShapes(shapes: PathShapes | PointShapes) {
  return encode(
    'arcIds' in shapes
      ? [shapes.featureOffsets, shapes.partOffsets, shapes.arcIds]
      : [shapes.featureOffsets, shapes.xx, shapes.yy],
  );
}

export function decodePaths(bytes: Uint8Array): PathShapes {
  const { read } = columns(bytes, [3]);
  return {
    featureOffsets: read(Uint32Array),
    partOffsets: read(Uint32Array),
    arcIds: read(Int32Array),
  };
}

export function decodePoints(bytes: Uint8Array): PointShapes {
  const { read } = columns(bytes, [3]);
  return { featureOffsets: read(Uint32Array), xx: read(Float64Array), yy: read(Float64Array) };
}

export function encodeValue(value: unknown): JsonData {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value))
    return Object.is(value, -0) ? ['-0'] : value;
  if (typeof value === 'bigint') return ['bigint', String(value)];
  if (value === undefined) return ['absent'];
  if (isDate(value)) return ['date', value.toISOString()];
  if (isBinary(value)) return ['bytes', [...value]];
  if (Array.isArray(value)) {
    const items = new Array<JsonData>(value.length);
    for (let i = 0; i < items.length; i++)
      items[i] = Object.hasOwn(value, i) ? encodeValue(value[i]) : ['hole'];
    return ['list', items];
  }
  if (
    value &&
    typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  ) {
    return ['row', Object.entries(value).map(([key, item]) => [key, encodeValue(item)])];
  }
  throw new EmapError('LOSSY_CONVERSION', 'A table value has no portable encoding');
}

export function decodeValue(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (!Array.isArray(value)) throw new EmapError('INVALID_INPUT', 'Invalid table payload');
  const payload: unknown = value[1];
  if (value.length !== (value[0] === '-0' || value[0] === 'absent' ? 1 : 2))
    throw new EmapError('INVALID_INPUT', 'Invalid table value length');
  switch (value[0]) {
    case '-0':
      return -0;
    case 'absent':
      return undefined;
    case 'bigint':
      if (typeof payload === 'string' && /^-?(?:0|[1-9]\d*)$/.test(payload)) return BigInt(payload);
      break;
    case 'date':
      if (typeof payload === 'string' && Number.isFinite(Date.parse(payload)))
        return new Date(payload);
      break;
    case 'bytes':
      if (
        Array.isArray(payload) &&
        payload.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
      ) {
        return Uint8Array.from(payload);
      }
      break;
    case 'list':
      if (Array.isArray(payload)) {
        const list = new Array<unknown>(payload.length);
        for (let i = 0; i < payload.length; i++) {
          const item: unknown = payload[i];
          if (Array.isArray(item) && item.length === 1 && item[0] === 'hole') continue;
          list[i] = decodeValue(item);
        }
        return list;
      }
      break;
    case 'row':
      if (Array.isArray(payload)) {
        return Object.fromEntries(
          payload.map((pair) => {
            if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') {
              throw new EmapError('INVALID_INPUT', 'Invalid table entry');
            }
            return [pair[0], decodeValue(pair[1])];
          }),
        );
      }
      break;
  }
  throw new EmapError('INVALID_INPUT', 'Unknown table value type');
}

export function encodeRows(rows: readonly unknown[]) {
  return new TextEncoder().encode(JSON.stringify(encodeValue(rows)));
}

export function decodeRows(bytes: Uint8Array): unknown[] {
  const decoded = decodeValue(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  if (!Array.isArray(decoded)) throw new EmapError('INVALID_INPUT', 'Missing records');
  return decoded;
}
