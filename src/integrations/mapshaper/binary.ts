import { getDefaultMapshaperAdapter } from './adapter';
import { yieldToHost } from '../../shared/yield-to-host';
import type { PackedSession } from '../../shared/types/mapshaper-commands';

const ARRAY_CHUNK_LENGTH = 2048;
const ARRAY_CHUNK_THRESHOLD = 4096;
const ARRAY_HOLE_KEY = '~';
const NEGATIVE_ZERO_KEY = '-';
const ARRAY_HOLE = { [ARRAY_HOLE_KEY]: true };
const NEGATIVE_ZERO = { [NEGATIVE_ZERO_KEY]: true };
type WorkerPath = Array<string | number>;

interface BinaryChunk {
  attachment?: number;
  bytes?: Uint8Array;
}
interface ChunkedArray {
  path: WorkerPath;
  length: number;
  chunks: BinaryChunk[];
}

/** Keep data under an envelope: unpackSessionData restores only root datasets. */
export function encodeWorkerData(
  value: unknown,
  attachments?: Uint8Array[],
  preserveSparseValues = false,
): Uint8Array {
  const views: Array<{
    path: WorkerPath;
    type: string;
    bytes?: Uint8Array;
    attachment?: number;
  }> = [];
  const attached = new Map<ArrayBufferLike, Map<string, number>>();
  const dates: Array<{ path: WorkerPath; time: number }> = [];
  const arrays: ChunkedArray[] = [];
  const ancestors = new Set<object>();
  const visitArray = (item: unknown[], path: WorkerPath, start: number, end: number) => {
    const result: unknown[] = [];
    result.length = end - start;
    for (let i = start; i < end; i++) {
      const descriptor = Object.getOwnPropertyDescriptor(item, String(i));
      if (!descriptor) {
        if (preserveSparseValues) result[i - start] = ARRAY_HOLE;
        continue;
      }
      if (!('value' in descriptor))
        throw new TypeError('Worker binary data must not contain accessors');
      result[i - start] = visit(descriptor.value, [...path, i]);
    }
    return result;
  };
  const visit = (item: unknown, path: WorkerPath): unknown => {
    if (preserveSparseValues && Object.is(item, -0)) return NEGATIVE_ZERO;
    if (item instanceof Date) {
      dates.push({ path, time: Date.prototype.getTime.call(item) });
      return null;
    }
    if (typeof item === 'function' || typeof item === 'symbol' || typeof item === 'bigint')
      throw new TypeError('Unsupported Worker binary value');
    if (path.length > 128) throw new RangeError('Worker binary data exceeds maximum depth');
    if (ArrayBuffer.isView(item) || item instanceof ArrayBuffer) {
      const bytes =
        item instanceof ArrayBuffer
          ? new Uint8Array(item)
          : new Uint8Array(item.buffer, item.byteOffset, item.byteLength);
      if (attachments && bytes.byteLength >= 64 * 1024 && attachments.length < 4000) {
        let entries = attached.get(bytes.buffer);
        if (!entries) attached.set(bytes.buffer, (entries = new Map<string, number>()));
        const key = `${bytes.byteOffset}:${bytes.byteLength}`;
        let attachment = entries.get(key);
        if (attachment === undefined) {
          attachment = attachments.length;
          entries.set(key, attachment);
          attachments.push(bytes);
        }
        views.push({ path, type: item.constructor.name, attachment });
      } else views.push({ path, type: item.constructor.name, bytes });
      return null;
    }
    if (item && typeof item === 'object') {
      if (ancestors.has(item)) throw new TypeError('Cyclic Worker binary data is unsupported');
      if (!Array.isArray(item) && !isWorkerRecord(item))
        throw new TypeError('Unsupported Worker binary object');
      ancestors.add(item);
      try {
        if (Array.isArray(item)) {
          if (attachments && item.length > ARRAY_CHUNK_THRESHOLD) {
            const array: ChunkedArray = { path, length: item.length, chunks: [] };
            arrays.push(array);
            for (let i = 0; i < item.length; i += ARRAY_CHUNK_LENGTH) {
              const payload = visitArray(
                item,
                path,
                i,
                Math.min(item.length, i + ARRAY_CHUNK_LENGTH),
              );
              const first = payload[0];
              const keys = isWorkerRecord(first) ? Object.keys(first) : null;
              const tabular =
                keys !== null &&
                keys.every((key) => key.startsWith(':')) &&
                Object.keys(payload).length === payload.length &&
                payload.every((row): row is Record<string, unknown> => {
                  if (!isWorkerRecord(row)) return false;
                  const names = Object.keys(row);
                  return names.length === keys.length && names.every((name, i) => name === keys[i]);
                });
              const bytes = Uint8Array.from(
                getDefaultMapshaperAdapter().pack({
                  datasets: [],
                  payload: tabular ? payload.map((row) => keys.map((name) => row[name])) : payload,
                  ...(tabular ? { keys } : {}),
                }),
              );
              if (attachments.length < 4000) {
                array.chunks.push({ attachment: attachments.length });
                attachments.push(bytes);
              } else array.chunks.push({ bytes });
            }
            return null;
          }
          return visitArray(item, path, 0, item.length);
        }
        // Escape every payload key: mapshaper's codec rewrites __proto__ keys.
        return Object.fromEntries(
          Object.keys(item).map((key) => {
            const descriptor = Object.getOwnPropertyDescriptor(item, key);
            if (!descriptor || !('value' in descriptor))
              throw new TypeError('Worker binary data must not contain accessors');
            return [':' + key, visit(descriptor.value, [...path, key])];
          }),
        );
      } finally {
        ancestors.delete(item);
      }
    }
    return item;
  };
  // mapshaper's MessagePack codec treats arbitrary typed views as bytes, losing
  // their element type. Keep exact view bytes and restore only recorded paths.
  return Uint8Array.from(
    getDefaultMapshaperAdapter().pack({
      datasets: [],
      payload: visit(value, []),
      views,
      dates,
      arrays,
    }),
  );
}
export function isWorkerRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function ownWorkerField(value: object, key: string | number): unknown {
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function isArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function readWorkerPacket(value: unknown): WorkerDataPacket {
  if (value instanceof Uint8Array) return { bytes: value, buffers: [] };
  if (!isWorkerRecord(value)) throw new TypeError('Invalid Worker data packet');
  const bytes = ownWorkerField(value, 'bytes');
  const buffers = ownWorkerField(value, 'buffers');
  if (
    !(bytes instanceof Uint8Array) ||
    !isArray(buffers) ||
    !buffers.every((buffer) => buffer instanceof Uint8Array)
  )
    throw new TypeError('Invalid Worker data packet');
  return { bytes, buffers };
}

async function readEnvelope(bytes: Uint8Array): Promise<Record<string, unknown>> {
  const envelope: unknown = await getDefaultMapshaperAdapter().unpackSessionData(bytes);
  if (!isWorkerRecord(envelope) || !Object.hasOwn(envelope, 'payload'))
    throw new TypeError('Invalid Worker binary envelope');
  return envelope;
}

function restoreKeys(item: unknown): unknown {
  if (isArray(item)) {
    for (let i = 0; i < item.length; i++) {
      if (!Object.hasOwn(item, i)) continue;
      const value = item[i];
      if (isWorkerRecord(value) && ownWorkerField(value, ARRAY_HOLE_KEY) === true)
        Reflect.deleteProperty(item, String(i));
      else item[i] = restoreKeys(value);
    }
    return item;
  }
  if (item === null || typeof item !== 'object') return item;
  if (!isWorkerRecord(item)) throw new TypeError('Invalid Worker binary object');
  if (ownWorkerField(item, NEGATIVE_ZERO_KEY) === true) return -0;
  return Object.fromEntries(
    Object.entries(item).map(([key, value]) => {
      if (!key.startsWith(':')) throw new TypeError('Invalid Worker record key');
      return [key.slice(1), restoreKeys(value)];
    }),
  );
}

function readAttachment(
  entry: Record<string, unknown>,
  attachments: readonly Uint8Array[],
  kind: 'array' | 'binary',
): { bytes: Uint8Array; attached: boolean } {
  const index = ownWorkerField(entry, 'attachment');
  let bytes: unknown;
  if (index === undefined) bytes = ownWorkerField(entry, 'bytes');
  else if (typeof index === 'number' && Number.isSafeInteger(index) && index >= 0)
    bytes = ownWorkerField(attachments, index);
  if (!(bytes instanceof Uint8Array)) throw new TypeError(`Invalid Worker ${kind} attachment`);
  return { bytes, attached: index !== undefined };
}

export async function decodeWorkerData(data: unknown): Promise<unknown> {
  const { bytes, buffers } = readWorkerPacket(data);
  const envelope = await readEnvelope(bytes);
  const views = ownWorkerField(envelope, 'views');
  const dates = ownWorkerField(envelope, 'dates') ?? [];
  const arrays = ownWorkerField(envelope, 'arrays') ?? [];
  if (!isArray(views) || !isArray(dates) || !isArray(arrays))
    throw new TypeError('Invalid Worker binary envelope');

  let result = restoreKeys(ownWorkerField(envelope, 'payload'));
  const assign = (path: unknown, value: unknown) => {
    if (!isArray(path)) throw new TypeError('Invalid Worker binary path');
    if (!path.length) {
      if (result !== null) throw new TypeError('Invalid Worker binary path');
      result = value;
      return;
    }
    let target = result;
    for (let i = 0; i < path.length; i++) {
      const key = ownWorkerField(path, i);
      if (isArray(target)) {
        if (typeof key !== 'number' || !Number.isInteger(key) || key < 0 || key >= target.length)
          throw new TypeError('Invalid Worker binary path');
      } else if (typeof key !== 'string' || !isWorkerRecord(target)) {
        throw new TypeError('Invalid Worker binary path');
      }
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      if (!descriptor || !('value' in descriptor))
        throw new TypeError('Invalid Worker binary path');
      const member: unknown = descriptor.value;
      if (i === path.length - 1) {
        if (member !== null) throw new TypeError('Invalid Worker binary path');
        Object.defineProperty(target, key, { ...descriptor, value });
        return;
      }
      target = member;
    }
  };

  if (arrays.length) await yieldToHost({ timerTurn: true });
  let slice = performance.now();
  for (const array of arrays) {
    if (!isWorkerRecord(array)) throw new TypeError('Invalid Worker chunked array');
    const length = ownWorkerField(array, 'length');
    const chunks = ownWorkerField(array, 'chunks');
    if (
      typeof length !== 'number' ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > 0xffffffff ||
      !isArray(chunks) ||
      chunks.length !== Math.ceil(length / ARRAY_CHUNK_LENGTH)
    )
      throw new TypeError('Invalid Worker chunked array');
    const values: unknown[] = [];
    values.length = length;
    assign(ownWorkerField(array, 'path'), values);
    let offset = 0;
    for (const chunk of chunks) {
      if (!isWorkerRecord(chunk)) throw new TypeError('Invalid Worker array chunk');
      const { bytes: chunkBytes } = readAttachment(chunk, buffers, 'array');
      const decoded = await readEnvelope(chunkBytes);
      const payload = restoreKeys(ownWorkerField(decoded, 'payload'));
      if (
        !isArray(payload) ||
        payload.length > ARRAY_CHUNK_LENGTH ||
        offset + payload.length > values.length
      )
        throw new TypeError('Invalid Worker array chunk');
      const keys = ownWorkerField(decoded, 'keys');
      let items = payload;
      if (keys !== undefined) {
        if (
          !isArray(keys) ||
          !keys.every((key): key is string => typeof key === 'string' && key.startsWith(':'))
        )
          throw new TypeError('Invalid Worker record chunk');
        items = items.map((row) => {
          if (!isArray(row) || row.length !== keys.length)
            throw new TypeError('Invalid Worker record chunk');
          return Object.fromEntries(
            keys.map((key, i) => [key.slice(1), Object.hasOwn(row, i) ? row[i] : undefined]),
          );
        });
      }
      for (let i = 0; i < items.length; i++, offset++) {
        if (Object.hasOwn(items, i)) values[offset] = items[i];
      }
      if (performance.now() - slice > 4) {
        await yieldToHost();
        slice = performance.now();
      }
    }
    if (offset !== values.length) throw new TypeError('Incomplete Worker array chunks');
  }
  for (const date of dates) {
    if (!isWorkerRecord(date)) throw new TypeError('Invalid Worker binary date');
    const time = ownWorkerField(date, 'time');
    if (typeof time !== 'number') throw new TypeError('Invalid Worker binary date');
    assign(ownWorkerField(date, 'path'), new Date(time));
  }
  const constructors: Record<string, new (buffer: ArrayBuffer) => ArrayBufferView> = {
    Int8Array,
    Uint8Array,
    Uint8ClampedArray,
    Int16Array,
    Uint16Array,
    Int32Array,
    Uint32Array,
    Float32Array,
    Float64Array,
    BigInt64Array,
    BigUint64Array,
    DataView,
  };
  for (const view of views) {
    if (!isWorkerRecord(view)) throw new TypeError('Invalid Worker binary view');
    const type = ownWorkerField(view, 'type');
    if (typeof type !== 'string') throw new TypeError('Invalid Worker binary view');
    const { bytes: viewBytes, attached } = readAttachment(view, buffers, 'binary');
    const buffer =
      attached &&
      viewBytes.byteOffset === 0 &&
      viewBytes.byteLength === viewBytes.buffer.byteLength &&
      viewBytes.buffer instanceof ArrayBuffer
        ? viewBytes.buffer
        : Uint8Array.from(viewBytes).buffer;
    const Ctor = Object.hasOwn(constructors, type) ? constructors[type] : undefined;
    if (!Ctor && type !== 'ArrayBuffer') throw new Error(`Unsupported Worker binary view: ${type}`);
    assign(ownWorkerField(view, 'path'), Ctor ? new Ctor(buffer) : buffer);
  }
  return result;
}

export async function decodeWorkerSession(data: unknown): Promise<PackedSession> {
  const session = await decodeWorkerData(data);
  if (!isWorkerRecord(session)) throw new TypeError('Invalid Mapshaper Worker session');
  const datasets = ownWorkerField(session, 'datasets');
  if (datasets !== undefined && !isArray(datasets))
    throw new TypeError('Invalid Mapshaper Worker datasets');
  return session;
}

export interface WorkerDataPacket {
  bytes: Uint8Array;
  buffers: Uint8Array[];
}
export function encodeWorkerPacket(
  value: unknown,
  transfer: readonly Transferable[] = [],
  preserveSparseValues = false,
): WorkerDataPacket {
  const buffers: Uint8Array[] = [];
  const bytes = encodeWorkerData(value, buffers, preserveSparseValues);
  const owned = new Set(transfer);
  return {
    bytes,
    buffers: buffers.map((view) =>
      view.buffer instanceof ArrayBuffer &&
      owned.has(view.buffer) &&
      view.byteOffset === 0 &&
      view.byteLength === view.buffer.byteLength
        ? view
        : view.slice(),
    ),
  };
}
export function workerPacketTransfers(packet: WorkerDataPacket): ArrayBuffer[] {
  return [
    ...new Set([packet.bytes.buffer, ...packet.buffers.map((view) => view.buffer)]),
  ] as ArrayBuffer[];
}

export function workerDataByteBound(value: unknown, limit = 2 * 1024 ** 3): number {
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
      bytes += item.length * 3 + 8;
      return;
    }
    if (typeof item === 'function' || typeof item === 'symbol' || typeof item === 'bigint')
      throw new TypeError('Unsupported Worker binary value');
    if (!item || typeof item !== 'object') {
      bytes += 9;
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
          const cost = key.length * 3 + 12;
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
