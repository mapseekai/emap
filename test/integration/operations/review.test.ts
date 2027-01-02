import { historyPlugin } from '../../../src/runtime/presets/editor';
import { it, expect } from 'vitest';
import { createWorkspace } from '../../../src';
import { analysisPreset, createAnalysisPlugin } from '../../../src/runtime/plugins/analysis';
it('retires IDs when unrelated sources replace a target and never reuses them after undo', async () => {
  const ws = await createWorkspace({
    preset: { workspace: [...analysisPreset.workspace, historyPlugin] },
  });
  try {
    const load = async (id: string) => {
      await ws.addSource(id, {
        type: 'vector',
        data: {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: { name: id },
              geometry: { type: 'Point', coordinates: [3, 5] },
            },
          ],
        },
      });
      return { sourceId: id, dataLayerId: ws.getSource(id)!.getLayers()[0]!.id };
    };
    const a = await load('a'),
      b = await load('b');
    const prev = ws.features.page(a, { limit: 1 }).items[0]!.feature;
    const arg = {
      id: 'geometry.explode',
      input: { input: { type: 'layer', ref: b }, options: {} },
      output: { mode: 'replace' as const, target: a },
    };
    await ws.operations.execute(arg);
    expect(() => ws.getProperties(prev)).toThrow();
    const now = ws.features.page(a, { limit: 1 }).items[0]!.feature;
    expect(ws.getProperties(now).name).toBe('b');
    expect(now.featureId).not.toBe(prev.featureId);
    await ws.history.undoAsync();
    await ws.operations.execute(arg);
    const after = ws.features.page(a, { limit: 1 }).items[0]!.feature;
    expect(after.featureId).not.toBe(now.featureId);
  } finally {
    await ws.dispose();
  }
});
it('projects no attributes for range and rejects a geometry copy that exceeds its memory plan', async () => {
  const ws = await createWorkspace({
    preset: {
      workspace: [
        ...analysisPreset.workspace.slice(0, -1),
        createAnalysisPlugin({ memoryBytes: 1024 }),
      ],
    },
  });
  try {
    const size = 1024 * 1024;
    await ws.addSource('a', {
      type: 'vector',
      data: {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: { name: 'a'.repeat(size) },
            geometry: { type: 'Point', coordinates: [3, 5] },
          },
        ],
      },
    });
    const ref = { sourceId: 'a', dataLayerId: ws.getSource('a')!.getLayers()[0]!.id };
    const request = { id: 'features.range', input: { layer: ref, bounds: [0, 0, 15, 15] } };
    const plan = await ws.operations.plan(request);
    expect(plan.bytes).toBeLessThan(1024);
    const native = globalThis.structuredClone;
    let copied = false;
    globalThis.structuredClone = (value, ...rest) => {
      if (Array.isArray(value) && value[0]?.name?.length === size) copied = true;
      return native(value, ...rest);
    };
    try {
      expect(await ws.operations.execute(request)).toHaveLength(1);
      expect(copied).toBe(false);
      await expect(
        ws.operations.execute({
          id: 'geometry.explode',
          input: { input: { type: 'layer', ref }, options: {} },
        }),
      ).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
      expect(copied).toBe(false);
    } finally {
      globalThis.structuredClone = native;
    }
  } finally {
    await ws.dispose();
  }
});
