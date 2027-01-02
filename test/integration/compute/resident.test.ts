import { expect, it, vi, onTestFinished } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { nodeEndpoint } from '@mapseekai/tasklane/node';
import { build } from 'esbuild';
import { createWorkerRuntime } from '@mapseekai/tasklane';
import { MIB } from '../../../src/integrations/tasklane/runtime';
import { datasetBudget } from '../../../src/runtime/worker/dataset-budget';
import { retainDataset } from '@mapseekai/emap/compute';
import { DatasetCheckpoint } from '../../../src/engine/compute/checkpoint';
import { stageGeoJSON } from '../../../src/engine/data/geojson';
import type { VectorDataset } from '../../../src/domain/data/dataset';
import { createDataTable } from '../../../src/domain/data/table';
import { pointBatch } from '../../fixtures/compute/geometry-reservation';

vi.mock('../../../src/integrations/mapshaper/adapter', () => {
  throw new Error('Native resident frames must work without loading Mapshaper');
});

async function startPool(limit = 256 * MIB) {
  const dir = mkdtempSync(join(tmpdir(), 'emap-compute-worker-'));
  const outfile = join(dir, 'worker.mjs');
  const workers: Worker[] = [];
  const pool = createWorkerRuntime({
    budgets: {
      inputBytes: limit,
      scratchBytes: limit,
      outputBytes: limit,
      residentBytes: limit,
      cacheBytes: limit,
    },
    pools: {
      mapshaper: {
        size: 1,
        cacheBytes: Math.min(64 * MIB, limit),
        cacheEntries: 8,
        allowHardCancel: true,
        factory: () => {
          const worker = new Worker(outfile);
          workers.push(worker);
          return nodeEndpoint(worker);
        },
      },
    },
  });

  onTestFinished(async () => {
    await pool.dispose();
    rmSync(dir, { force: true, recursive: true });
  });
  await build({
    entryPoints: ['test/fixtures/compute/worker.ts'],
    platform: 'node',
    format: 'esm',
    bundle: true,
    outfile,
  });
  return { pool, workers };
}

const revision = { datasetId: 's', generation: 'g', revision: 1 };

function table(records: Record<string, unknown>[], columns: string[] = ['value']): VectorDataset {
  return {
    kind: 'vector',
    id: 's',
    name: 'table',
    info: {},
    layers: [
      {
        id: 'l',
        name: 'l',
        sourceId: 's',
        geometry_type: 'table',
        layout: 'XY',
        shapes: null,
        featureIds: Uint32Array.from({ length: records.length }, (_, i) => i + 1),
        data: createDataTable(records),
        fields: columns.map((name) => ({ name, type: 'int32', nullable: true })),
      },
    ],
  };
}

it('restores a native dataset into a fresh physical worker and rejects the stale session after a crash', async () => {
  const { pool, workers } = await startPool();
  const { layers } = stageGeoJSON(
    {
      type: 'Feature',
      id: 'point-9',
      properties: { units: 91456789012345678n },
      geometry: { type: 'Point', coordinates: [8, 4] },
    },
    { sourceId: 's', layerId: 'l', name: 'layer' },
  );
  const input: VectorDataset = { kind: 'vector', id: 's', name: 'points', layers, info: {} };
  const before = await retainDataset(pool, input, revision);
  expect(await before.fields({ layerId: 'l', ids: ['point-9'], columns: ['units'] })).toEqual([
    {
      kind: 'attributes',
      layerId: 'l',
      ids: ['point-9'],
      snapshot: before.snapshot,
      columns: ['units'],
      rows: [{ units: 91456789012345678n }],
    },
  ]);
  const first = await before.read();
  expect(first.layers[0]!.data!.getRecordAt(0).units).toBe(91456789012345678n);
  expect(first.layers[0]!.featureIds).toEqual(['point-9']);
  expect(await before.read()).toMatchObject({ id: 's' });
  const files = new Map<string, Uint8Array>();
  const checkpoint = new DatasetCheckpoint({
    async write(name, bytes) {
      files.set(name, bytes.slice());
    },
    async read(name) {
      const bytes = files.get(name);
      if (!bytes) throw new DOMException(name, 'NotFoundError');
      return bytes.slice();
    },
    async remove(name) {
      files.delete(name);
    },
  });
  await checkpoint.save(first, revision.revision, before.snapshot);
  const oldGeneration = checkpoint.session;
  await workers[0]!.terminate();
  await expect(before.read()).rejects.toThrow();
  await before.dispose();
  const recovered = await checkpoint.recover(2, async (snapshot, revision) => {
    if (revision !== 2) return;
    const layer = snapshot.layers[0]!;
    if (layer.geometry_type !== 'point') return;
    layer.shapes.xx[0] = 12.5;
    return snapshot;
  });
  expect(recovered.generation).not.toBe(oldGeneration);
  const after = await retainDataset(pool, recovered.dataset, {
    ...revision,
    revision: recovered.revision,
  });
  try {
    expect(after.generation).not.toEqual(before.generation);
    const fresh = (await after.read()).layers[0]!;
    expect(fresh.shapes).toEqual(recovered.dataset.layers[0]!.shapes);
    expect(fresh.shapes).toMatchObject({ xx: Float64Array.of(12.5) });
    expect(fresh.featureIds).toEqual(['point-9']);
    expect(fresh.data!.getRecordAt(0).units).toBe(91456789012345678n);
    expect(first.layers[0]!.shapes).toEqual(input.layers[0]!.shapes);
    await expect(before.read()).rejects.toThrow('Expired');
  } finally {
    await after.dispose();
  }
  expect(pool.stats.reserved.residentBytes).toBe(0);
});

it('transfers native point and attribute frames beyond the packet object limit', async () => {
  const { pool } = await startPool();
  const points = pointBatch(100_001);
  const resident = await retainDataset(pool, points, { ...revision, datasetId: points.id });
  try {
    const batches = await resident.fields({
      layerId: 'pt',
      ids: Array.from({ length: 100_001 }, (_, i) => i + 1),
      columns: ['value'],
    });
    expect(batches.reduce((sum, batch) => sum + batch.ids.length, 0)).toBe(100_001);
    expect(batches.at(-1)?.rows.at(-1)).toEqual({ value: 100_000 });
    const restored = await resident.read();
    expect(restored.layers[0]!.featureIds).toBeInstanceOf(Uint32Array);
    expect(restored.layers[0]!.featureIds.at(-1)).toBe(100_001);
    expect(restored.layers[0]!.data!.getRecordAt(100_000)).toEqual({ value: 100_000 });
    expect(points.layers[0]!.featureIds.at(-1)).toBe(100_001);
  } finally {
    await resident.dispose();
  }
  expect(pool.stats.reserved.residentBytes).toBe(0);
}, 15000);

it('captures caller data before startup and the field selection before queued work', async () => {
  const { pool } = await startPool();
  const records = [{ value: 1 }, { value: 2 }];
  const pending = retainDataset(pool, table(records), revision);
  records[0]!.value = 3;
  const session = await pending;
  try {
    const reading = session.read();
    const select = { layerId: 'l', ids: [1], columns: ['value'] };
    const projecting = session.fields(select);
    select.ids[0] = 2;
    select.columns[0] = 'missing';
    select.layerId = 'other';
    const [loaded, projected] = await Promise.all([reading, projecting]);
    expect(loaded.layers[0]!.data!.getRecordAt(0)).toEqual({ value: 1 });
    expect(projected[0]).toMatchObject({
      layerId: 'l',
      ids: [1],
      columns: ['value'],
      rows: [{ value: 1 }],
    });
  } finally {
    await session.dispose();
  }
  expect(pool.stats.reserved.residentBytes).toBe(0);
});

it('projects one cell within the same budget as a full read and frees the reservation', async () => {
  const data = pointBatch(5000);
  const version = { ...revision, datasetId: data.id };
  const limit = datasetBudget(
    data,
    JSON.stringify([data.id, version.generation, version.revision]),
  );
  const { pool } = await startPool(limit);
  const session = await retainDataset(pool, data, version);
  try {
    expect((await session.read()).layers[0]!.featureIds).toHaveLength(5000);
    const [batch] = await session.fields({ layerId: 'pt', ids: [13], columns: ['value'] });
    expect(batch?.rows).toEqual([{ value: 12 }]);
  } finally {
    await session.dispose();
  }
  expect(pool.stats.reserved.residentBytes).toBe(0);
});

it('reserves output for absent properties on sparse projected rows', async () => {
  const { pool } = await startPool();
  const columns = Array.from({ length: 512 }, (_, i) => 'column' + i);
  const data = table(
    Array.from({ length: 100 }, () => ({})),
    columns,
  );
  const session = await retainDataset(pool, data, revision);
  try {
    const ids = Array.from(data.layers[0]!.featureIds);
    const batches = await session.fields({
      layerId: 'l',
      ids,
      columns,
    });
    expect(batches.flatMap((batch) => batch.ids)).toEqual(ids);
    const rows = batches.flatMap((batch) => batch.rows);
    expect(rows).toHaveLength(100);
    for (const row of rows) {
      expect(Object.keys(row)).toEqual(columns);
      expect(Object.values(row).every((value) => value === undefined)).toBe(true);
    }
  } finally {
    await session.dispose();
  }
  expect(pool.stats.reserved.residentBytes).toBe(0);
});

it('round-trips more layers than the Tasklane buffer limit', async () => {
  const { pool } = await startPool();
  const data = table([{ value: 2 }]);
  data.layers = Array.from({ length: 4095 }, (_, i) => ({ ...data.layers[0]!, id: 'l' + i }));
  const session = await retainDataset(pool, data, revision);
  try {
    const restored = await session.read();
    expect(restored.layers).toHaveLength(4095);
    expect(restored.layers.at(-1)?.data?.getRecordAt(0)).toEqual({ value: 2 });
  } finally {
    await session.dispose();
  }
});

it('charges long snapshot IDs on both control and data messages', async () => {
  const { pool } = await startPool();
  const data = table([{ value: 3 }]);
  const generation = '长'.repeat(2500);
  const session = await retainDataset(pool, data, { ...revision, generation });
  try {
    expect((await session.read()).layers[0]?.id).toBe('l');
    const [batch] = await session.fields({ layerId: 'l', ids: [1], columns: ['value'] });
    expect(batch?.snapshot).toBe(JSON.stringify(['s', generation, 1]));
  } finally {
    await session.dispose();
  }
});
