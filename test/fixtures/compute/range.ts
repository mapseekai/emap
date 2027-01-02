import type { Bounds, ComputeBackend } from '@mapseekai/emap/compute';
import { queryBounds, rangeQuery } from '@mapseekai/emap/compute';
import type { FeatureId, DataLayer } from '@mapseekai/emap/data';

interface RangeModule extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  abi(): number;
  reserve(version: number, count: number): number;
  build(length: number, rows: number): number;
  query(x0: number, y0: number, x1: number, y1: number): number;
  results(): number;
  allocated(): number;
  release(): void;
}

function checkedView(memory: WebAssembly.Memory, address: number, length: number, stride: number) {
  if (
    !address ||
    address % (stride === 24 ? 8 : 4) !== 0 ||
    length < 0 ||
    !Number.isSafeInteger(length) ||
    length > (memory.buffer.byteLength - address) / stride
  )
    throw new RangeError('Invalid WASM output region');
  return new DataView(memory.buffer, address, length * stride);
}

/** A single snapshot owns each sorted index. No address escapes the module wrapper. */
export async function openRangeIndex(module: WebAssembly.Module, layer: DataLayer) {
  if (layer.geometry_type !== 'point' || layer.layout !== 'XY')
    throw new TypeError('The range ABI requires XY points');
  const { featureOffsets, xx, yy } = layer.shapes;
  const ids = Array.from<FeatureId>(layer.featureIds);
  if (
    xx.length !== yy.length ||
    featureOffsets.length !== ids.length + 1 ||
    featureOffsets[0] !== 0 ||
    featureOffsets[ids.length] !== xx.length
  )
    throw new Error('Invalid source offsets');
  const length = xx.length;
  const api = (await WebAssembly.instantiate(module)).exports as RangeModule;
  if (api.abi() !== 1) throw new Error('Incompatible range ABI');
  const address = api.reserve(1, length);
  try {
    const view = checkedView(api.memory, address, length, 24);
    for (let i = 0; i < ids.length; i++) {
      if (featureOffsets[i] > featureOffsets[i + 1]) throw new Error('Unordered row offsets');
      for (let p = featureOffsets[i]; p < featureOffsets[i + 1]; p++) {
        const offset = p * 24;
        view.setFloat64(offset, xx[p], true);
        view.setFloat64(offset + 8, yy[p], true);
        view.setUint32(offset + 16, i, true);
      }
    }
    if (!api.build(length, ids.length)) throw new Error('Invalid WASM range input');
  } catch (error) {
    api.release();
    throw error;
  }
  let closed = false;
  return {
    get capacity() {
      return api.memory.buffer.byteLength;
    },
    get bytes() {
      return api.allocated();
    },
    get copiedBytes() {
      return length * 20;
    },
    query(bounds: Bounds) {
      if (closed) throw new Error('Expired range generation');
      const count = api.query(...bounds);
      if (count < 0 || count > ids.length) throw new Error('Invalid range query');
      if (!count) return [];
      const memory = checkedView(api.memory, api.results(), count, 4);
      const output = [];
      let previous = -1;
      for (let i = 0; i < count; i++) {
        const row = memory.getUint32(i * 4, true);
        if (row <= previous || row >= ids.length) throw new Error('Unexpected range row');
        output.push(ids[row]!);
        previous = row;
      }
      return output;
    },
    close() {
      if (closed) return;
      closed = true;
      api.release();
    },
  };
}

/** Lazy opt-in. The standalone Rust module is supplied by the host. */
export function createRangeBackend(load: () => Promise<WebAssembly.Module>): ComputeBackend {
  return {
    id: 'rust',
    capabilities: [{ ...rangeQuery, location: 'main', conversion: 'wasm' }],
    async execute(request, layer) {
      const module = await load();
      request.signal?.throwIfAborted();
      const index = await openRangeIndex(module, layer);
      try {
        request.signal?.throwIfAborted();
        return { kind: 'ids', ids: index.query(queryBounds(request)) };
      } finally {
        index.close();
      }
    },
  };
}
