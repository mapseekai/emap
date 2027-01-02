import { describe, expect, it } from 'vitest';
import { collectTransferables } from './transferables';

describe('typed worker transfer buffers', () => {
  it('transfers every typed coordinate buffer and deduplicates backing storage', () => {
    const coordinates = new Float64Array(1000);
    const counts = new Int32Array(10);
    const bytes = new Uint8Array(20);
    const payload = {
      coordinates,
      view: new DataView(coordinates.buffer),
      nested: [counts, bytes, bytes.buffer],
      label: 'geometry',
    };
    expect(collectTransferables(payload)).toEqual([
      coordinates.buffer,
      counts.buffer,
      bytes.buffer,
    ]);
  });
  it('does not enumerate per-vertex properties of typed arrays', () => {
    const coordinates = new Float64Array(100_000);
    Object.defineProperty(coordinates, 'unexpected', {
      enumerable: true,
      get() {
        throw new Error('typed-array properties were enumerated');
      },
    });
    expect(collectTransferables({ coordinates })).toEqual([coordinates.buffer]);
  });
});

it('retains the entire backing allocation if one reachable subview has another owner', () => {
  const storage = new Float64Array(256);
  const view = storage.subarray(2, 4);
  const transferable = new Uint8Array(4);
  const payload = { storage, view, transferable };
  const transfer = collectTransferables(payload);
  expect(transfer).toEqual([transferable.buffer]);
  const copy = structuredClone(payload, { transfer });
  expect(storage.byteLength).toBe(2048);
  expect(view.byteLength).toBe(16);
  expect(copy.view.buffer).not.toBe(storage.buffer);
  expect(transferable.byteLength).toBe(0);
});

it('transfers the complete union of overlapping mesh slices once and retains gapped windows', () => {
  const values = new Uint8Array(48);
  const head = values.subarray(0, 17),
    middle = values.subarray(14, 30),
    tail = values.subarray(27);
  expect(collectTransferables([tail, head])).toEqual([]);
  const parts = [tail, middle, head];
  const transfer = collectTransferables(parts);
  expect(transfer).toEqual([values.buffer]);
  const copy = structuredClone(parts, { transfer });
  expect(values.byteLength).toBe(0);
  expect(copy[0]!.buffer).toBe(copy[2]!.buffer);
});
