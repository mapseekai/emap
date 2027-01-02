import { describe, it, expect, vi } from 'vitest';
import { createWorkspace, CRSDefinitions } from '../../../src';
import type { Authorize, SourceLayerRef } from '../../../src';
import { analysisPreset } from '../../../src/runtime/plugins/analysis';
import { historyPlugin } from '../../../src/runtime/plugins/editing/mutation';

const points = (id: string, offset = 0) => ({
  id,
  type: 'vector' as const,
  crs: CRSDefinitions.WebMercator,
  data: {
    type: 'FeatureCollection',
    features: [1, 2, 3].map((i) => ({
      type: 'Feature',
      id: i,
      properties: { count: i, name: id },
      geometry: { type: 'Point', coordinates: [i + offset, i + offset] },
    })),
  },
});
async function fixture(authorize?: Authorize) {
  const w = await createWorkspace({
    crs: 'EPSG:3857',
    preset: analysisPreset,
    plugins: [historyPlugin],
    authorize,
  });
  await w.addSources([points('a'), points('b', 100)]);
  const layer = (sourceId: string): SourceLayerRef => ({
    sourceId,
    dataLayerId: w.getSource(sourceId)!.getLayers()[0].id,
  });
  const a = layer('a'),
    b = layer('b');
  const input = { type: 'layer' as const, ref: a };
  return { w, layer, a, b, input, ops: w.operations };
}

describe('operations bound to one workspace', () => {
  it('executes one authorized scoped range per task, without a write or a second registration', async () => {
    const { w, ops, a, b } = await fixture();
    try {
      const listener = vi.fn();
      w.on('commit', listener);
      const args = { layer: a, bounds: [1, 1, 2, 2] as const };
      expect(ops.list().filter((o) => o.id === 'features.range')).toHaveLength(1);
      expect(await ops.run('features.range', args)).toEqual([1, 2]);
      expect(await ops.runDynamic('features.range', args)).toEqual([1, 2]);
      await expect(
        ops.run('features.range', { ...args, layer: { ...a, dataLayerId: b.dataLayerId } }),
      ).rejects.toMatchObject({ code: 'TARGET_OUT_OF_SCOPE' });
      expect(listener).not.toHaveBeenCalled();
    } finally {
      await w.dispose();
    }
  });
  it('publishes a new native result once, follows a run reference and rejects stale selections', async () => {
    const { w, ops, a, input } = await fixture();
    try {
      const listener = vi.fn();
      w.on('commit', listener);
      const snapshot = w.features.snapshot(a);
      const original = w.sources.getVersion(a.sourceId);
      const output = await ops.run('geometry.reproject', { input, crs: 'EPSG:4326' });
      expect(output.receipt.impact.sourceIds).toEqual([output.layer.sourceId]);
      expect(w.features.describe(output.layer).count).toBe(3);
      expect(w.features.bounds({ ...output.layer, featureId: 1 })![0]).toBeCloseTo(
        0.00000898315,
        10,
      );
      expect(w.sources.isCurrent(original)).toBe(true);
      expect(listener).toHaveBeenCalledOnce();
      const request = {
        id: 'geometry.reproject',
        input: {
          input: { type: 'result', runId: output.receipt.runId!, port: 'output' },
          crs: 'EPSG:3857',
        },
        output: { mode: 'return' as const },
      };
      const preview = await ops.execute(request);
      expect(preview).toMatchObject({ kind: 'vector', layers: [{ geometry_type: 'point' }] });
      expect(listener).toHaveBeenCalledOnce();
      await w.attributes.update({ ...a, featureId: 2 }, { name: 'edited' });
      await expect(
        ops.run('geometry.reproject', {
          input: { type: 'features', snapshot, refs: [{ ...a, featureId: 2 }] },
          crs: 'EPSG:3857',
        }),
      ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
      await w.history.undoAsync();
      await w.history.undoAsync();
      expect(w.hasSource(output.layer.sourceId)).toBe(false);
      await expect(ops.execute(request)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    } finally {
      await w.dispose();
    }
  });
  it('checks masks and simplify options before a vendor call, freezes selected ids and handles temporary geometry', async () => {
    const { w, a, ops, input } = await fixture();
    try {
      for (const value of [
        { id: 'geometry.simplify', options: { interval: 10, percentage: 50 } },
        { id: 'geometry.clip', options: { bbox: [0, 0, 1, 1], mask: a } },
        { id: 'geometry.buffer', options: { distance: 1, units: 'feet' } },
      ]) {
        expect(
          await ops.check({ id: value.id, input: { input, options: value.options } }),
        ).toMatchObject({ available: false, error: { code: 'INVALID_INPUT' } });
      }
      const selected = {
        type: 'features' as const,
        refs: [{ ...a, featureId: 3 }],
        snapshot: w.features.snapshot(a),
      };
      const result = await ops.run('geometry.buffer', {
        input: selected,
        options: { distance: 1, units: 'meters' },
      });
      expect(w.features.describe(result.layer)).toMatchObject({
        geometryType: 'polygon',
        count: 1,
      });
      const temporary = await ops.run('geometry.buffer', {
        input: {
          type: 'geometry',
          geometry: { type: 'Point', coordinates: [2, 2] },
          crs: 'EPSG:3857',
        },
        options: { distance: 1, units: 'meters' },
      });
      expect(w.features.describe(temporary.layer).count).toBe(1);
      expect(w.getSources()).toHaveLength(4);
    } finally {
      await w.dispose();
    }
  });
  it('admits expanded regroup scratch before extracting either ownership group', async () => {
    const { w, ops, a, b } = await fixture();
    try {
      const paths = Array.from({ length: 800 }, (_, i) => [i, i]);
      await w.addSources(
        ['a', 'b'].map((source) => ({
          id: 'line-' + source,
          type: 'vector' as const,
          sourceCrs: CRSDefinitions.WebMercator,
          target: { source },
          data: { type: 'LineString', coordinates: paths },
        })),
      );
      await w.history.clear();
      const catalog = w.ctx.workspaceData.catalog;
      const before = catalog.state;
      const { memory } = catalog;
      const bytes = memory.stats.used;
      const publish = vi.fn();
      w.on('commit', publish);
      const topology = vi.spyOn(catalog.adapters!.topology, 'build');
      const request = () => ops.run('sources.regroup', { sources: ['line-b'], target: 'new' });
      const release = memory.hold('worker', memory.limit - bytes - 48 * 1024);
      try {
        await expect(request()).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
        expect(topology).not.toHaveBeenCalled();
      } finally {
        release();
      }
      expect(catalog.state).toBe(before);
      expect(memory.stats.used).toBe(bytes);
      expect(w.features.snapshot(a).datasetId).toBe(w.features.snapshot(b).datasetId);
      expect(w.history.canUndo()).toBe(false);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      await w.dispose();
    }
  });

  it('regroups whole sources atomically, retaining content versions and restoring identities on undo', async () => {
    const { w, ops, a, b } = await fixture();
    try {
      const keys = w.getSources().map((source) => w.sources.getVersion(source.id));
      expect(w.features.snapshot(a).datasetId).toBe(w.features.snapshot(b).datasetId);
      const committed = await ops.run('sources.regroup', { sources: ['b'], target: 'new' });
      expect(committed.changed).toBe(true);
      expect(w.features.snapshot(a).datasetId).not.toBe(w.features.snapshot(b).datasetId);
      expect(w.sources.isCurrent(keys)).toBe(true);
      expect(await w.history.undoAsync()).toBe(true);
      expect(w.features.snapshot(a).datasetId).toBe(w.features.snapshot(b).datasetId);
      expect(w.sources.isCurrent(keys)).toBe(true);
      const merged = await ops.run('layers.merge', { layers: [a, b], name: 'Combined' });
      expect(w.features.describe(merged.layer).count).toBe(6);
    } finally {
      await w.dispose();
    }
  });
  it('revalidates all owners of a write, distinguishes read-only preview and drops cancelled jobs', async () => {
    let edit = 0;
    const { w, ops, b, input } = await fixture(
      ({ action, operation }) =>
        action !== 'edit' || operation !== 'geometry.reproject' || ++edit < 3,
    );
    try {
      const listener = vi.fn();
      w.on('commit', listener);
      const request = {
        id: 'geometry.reproject',
        input: { input, crs: 'EPSG:3857' },
        output: { mode: 'replace' as const, target: b },
      };
      const task = ops.submit(request);
      await expect(task.result).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      expect(edit).toBe(3);
      expect(w.getProperties({ ...b, featureId: 1 }).name).toBe('b');
      const job = ops.submit({ ...request, output: { mode: 'return' } });
      job.cancel();
      await expect(job.result).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(listener).not.toHaveBeenCalled();
    } finally {
      await w.dispose();
    }
  });
});
