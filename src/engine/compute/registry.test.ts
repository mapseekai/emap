import { it, expect, vi } from 'vitest';
import { ComputeMemory, datasetColumns } from './memory';
import { ComputeRegistry } from './registry';
import type { ComputeBackend } from '../../domain/compute/contract';
import { rangeQuery } from '../../domain/compute/contract';
import type { VectorDataset } from '../../domain/data/dataset';
import { stageGeoJSON } from '../data/geojson';
import { createDataTable } from '../../domain/data/table';

function dataset() {
  const { layers } = stageGeoJSON(
    { type: 'Point', coordinates: [9, 7] },
    { sourceId: 's', layerId: 'l', name: 'Point' },
  );
  const input: VectorDataset = { kind: 'vector', id: 's', name: 'Point', layers, info: {} };
  return input;
}

it('charges stored attribute payloads once across table wrappers and releases the final owner', () => {
  const rows = [{ title: '星'.repeat(2048), id: 42n }];
  const input = dataset();
  input.layers[0].data = createDataTable(rows);
  expect(() => new ComputeMemory(4096).pinDatasets('source', [input])).toThrow(RangeError);
  const memory = new ComputeMemory(8192);
  const release = memory.pinDatasets('source', [input]);
  const { used } = memory.stats;
  expect(used).toBeGreaterThan(4096);
  const other = {
    ...input,
    layers: input.layers.map((layer) => ({ ...layer, data: createDataTable(rows) })),
  };
  const history = memory.pinDatasets('history', [other]);
  expect(memory.stats.used).toBe(used);
  release();
  expect(memory.stats.owners.history).toBe(used);
  history();
  expect(memory.stats.used).toBe(0);
});

it('evicts idle storage before admission, transfers it once and accounts published copies by physical bytes', () => {
  const memory = new ComputeMemory(32 * 1024 ** 2);
  const bytes = 1024 ** 2;
  const original = new Float64Array(bytes / 8).fill(13);
  const leave = memory.beginPreview();
  expect(memory.warm([original])).toBeUndefined();
  leave();
  const discard = memory.warm([original]);
  expect(memory.stats.used).toBe(bytes);
  const full = memory.claim('device', memory.limit);
  discard?.();
  full();
  expect(memory.stats.used).toBe(0);
  const close = memory.warm([original]);
  const lease = memory.copyColumns([original]);
  close?.();
  const block = lease.columns[0];
  block[10] = 31;
  const other = memory.copyColumns([original]);
  expect(other.columns[0].buffer).not.toBe(block.buffer);
  expect(other.columns[0][10]).toBe(13);
  expect(memory.stats.idleHits).toBe(1);
  other.release();
  const adopt = memory.pin('source', [block]);
  lease.release();
  expect(memory.stats.used).toBe(bytes);
  adopt();
  expect(memory.stats.used).toBe(0);
  const clean = memory.warm([original]);
  const changed = memory.copyColumns([new Float64Array(original.length).fill(27)]);
  expect(changed.columns[0][10]).toBe(27);
  clean?.();
  changed.release();
  expect(memory.stats.used).toBe(0);
  expect(() => memory.copyColumns(Array(33).fill(original))).toThrow(
    expect.objectContaining({ code: 'RESOURCE_LIMIT' }),
  );
});

it('pins a physical buffer once across history, index and geometry subviews and reserves temporary device output separately', async () => {
  const memory = new ComputeMemory(2048);
  const data = new Float64Array(128);
  const end = memory.pin('source', [data.subarray(1, 8), data.subarray(7, 24)]);
  const history = memory.pin('history', [data]);
  const index = memory.pin('index', [data.subarray(3, 19)]);
  const geometry = memory.pin('geometry', [data]);
  expect(memory.stats).toMatchObject({ used: 1024, pins: 1 });
  const task = new AbortController();
  const work = vi.fn(async () => 1);
  const pending = memory.reserve('device', 1500, task.signal, work);
  expect(work).not.toHaveBeenCalled();
  end();
  end();
  history();
  geometry();
  expect(memory.stats.used).toBe(1024);
  index();
  expect(await pending).toBe(1);
  expect(memory.stats).toMatchObject({ used: 0, pins: 0, peak: 1500 });
  const release = memory.pin('message', [data]);
  const cancelled = memory.reserve('worker', 1500, task.signal, work);
  task.abort();
  await expect(cancelled).rejects.toThrow();
  expect(work).toHaveBeenCalledOnce();
  release();
  await expect(
    memory.reserve('worker', 1000, new AbortController().signal, async () => {
      throw new Error('lost');
    }),
  ).rejects.toThrow('lost');
  expect(memory.stats).toMatchObject({ used: 0, reservations: 0 });
});

it('reevaluates waiting jobs when newer retained allocations outlive a worker', async () => {
  const memory = new ComputeMemory(1024);
  const signal = new AbortController().signal;
  const finish = memory.claim('worker', 512);
  const run = vi.fn(async () => true);
  const pending = memory.reserve('worker', 900, signal, run);
  expect(memory.stats.reservations).toBe(1);
  const keep = memory.claim('source', 256);
  finish();
  await expect(pending).rejects.toThrow('preparation budget');
  expect(run).not.toHaveBeenCalled();
  keep();
  expect(memory.stats).toMatchObject({ used: 0, reservations: 0 });
});

it('maps operation version, precision and execution location before allocation and rejects a late provider result', async () => {
  const memory = new ComputeMemory(500);
  const registry = new ComputeRegistry(memory);
  let wake!: () => void;
  const pending = new Promise<void>((resolve) => {
    wake = resolve;
  });
  let start!: () => void;
  const entered = new Promise<void>((resolve) => {
    start = resolve;
  });
  const provider: ComputeBackend = {
    id: 'cpu',
    capabilities: [{ ...rangeQuery, location: 'main', conversion: 'native' }],
    async execute() {
      start();
      await pending;
      return { kind: 'ids', ids: [0] };
    },
  };
  const remove = registry.register(provider);
  expect(() =>
    registry.register({
      ...provider,
      id: 'incompatible',
      capabilities: [{ ...provider.capabilities[0], semantics: 'different' }],
    }),
  ).toThrow('mismatch');
  const input = dataset();
  const query = {
    input,
    operation: 'range',
    version: 1,
    layerId: 'l',
    params: { bounds: [5, 2, 9, 7] },
  };
  expect(registry.plan(query)).toMatchObject({ backend: 'cpu', conversion: 'native' });
  expect(() => registry.plan({ ...query, version: 2 })).toThrow();
  expect(() => registry.plan({ ...query, backend: 'other' })).toThrow();
  expect(() => registry.plan({ ...query, topology: 'rebuild' })).toThrow('topology');
  const task = registry.run(query);
  await entered;
  expect(memory.stats.owners.source).toBeGreaterThan(0);
  remove();
  wake();
  await expect(task).rejects.toThrow();
  expect(memory.stats.used).toBe(0);
  expect(() => registry.plan(query)).toThrow();
  const tiny = new ComputeRegistry(new ComputeMemory(1));
  tiny.register(provider);
  await expect(tiny.run(query)).rejects.toThrow('budget');
  expect(datasetColumns(input).every((c) => c.buffer.byteLength > 0)).toBe(true);
});
