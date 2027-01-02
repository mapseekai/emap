import { expect, it, vi } from 'vitest';
import { createWorkspace, CRSDefinitions } from '../../../src';
import { historyPlugin } from '../../../src/runtime/plugins/editing/mutation';
import { analysisPreset } from '../../../src/runtime/plugins/analysis';
import {
  describeAgentTools,
  summarizeOperationResult,
  parseAgentRequest,
} from '../../../src/runtime/ai';

async function rows(field = 'name') {
  const workspace = await createWorkspace({
    preset: { workspace: [...analysisPreset.workspace, historyPlugin] },
    crs: 'EPSG:3857',
  });
  await workspace.addSource('stations', {
    type: 'vector',
    crs: CRSDefinitions.WebMercator,
    data: {
      type: 'Feature',
      id: 7,
      geometry: { type: 'Point', coordinates: [3, 4] },
      properties: { [field]: 'restricted' },
    },
  });
  const layer = {
    sourceId: 'stations',
    dataLayerId: workspace.getSource('stations')!.getLayers()[0].id,
  };
  return { workspace, layer };
}

it.each(['name', 'population_2020', 'area-km2', 'my.field', '行政编码', 'field:with=punctuation'])(
  'uses %s as a literal identifier when renaming an attribute',
  async (name) => {
    const { workspace, layer } = await rows(name);
    try {
      const result = await workspace.operations.run('fields.rename', {
        layer,
        fields: { [name]: 'next field' },
      });
      expect(result.changed).toBe(true);
      expect(workspace.features.describe(layer).fields.map((field) => field.name)).toEqual([
        'next field',
      ]);
      const record = workspace.features.page(layer).items[0];
      expect(record.properties).toEqual({ 'next field': 'restricted' });
      await workspace.history.undoAsync();
      expect(workspace.features.describe(layer).fields.map((field) => field.name)).toEqual([name]);
    } finally {
      await workspace.dispose();
    }
  },
);

it('validates the complete mapping before publication and keeps malformed input inert', async () => {
  const { workspace, layer } = await rows();
  try {
    const version = workspace.features.snapshot(layer);
    const listener = vi.fn();
    const stop = workspace.on('commit', listener);
    for (const fields of [
      '',
      0,
      false,
      {},
      [],
      { length: 0 },
      { name: '' },
      { name: 123 },
      { unknown: 'new' },
    ]) {
      await expect(
        workspace.operations.execute({ id: 'fields.rename', input: { layer, fields } }),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      expect(workspace.features.snapshot(layer)).toEqual(version);
    }
    const access = vi.fn(() => {
      throw new Error('length must not be read');
    });
    const trap = Object.defineProperty({}, 'length', { get: access, enumerable: true });
    expect(() =>
      parseAgentRequest({ id: 'fields.rename', version: 1, input: { layer, fields: trap } }),
    ).toThrow();
    expect(access).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
    stop();
  } finally {
    await workspace.dispose();
  }
});

it('propagates runnable schemas through scoped tool discovery with a pinned version', async () => {
  const { workspace } = await rows();
  try {
    const tools = describeAgentTools(workspace.operations);
    const serial = JSON.stringify(tools);
    expect(serial).not.toMatch(/__@[^"\s]+@\d+/);
    expect(serial).not.toContain('restricted');
    const rename = tools.find((tool) => tool.name === 'fields.rename')!;
    expect(rename.inputSchema.required).toEqual(['id', 'version', 'input']);
    expect(rename.inputSchema.properties.version.enum).toEqual([1]);
    expect(rename.inputSchema.properties.input).toMatchObject({
      additionalProperties: false,
      required: ['layer', 'fields'],
      properties: {
        fields: { type: 'object', minProperties: 1, additionalProperties: { type: 'string' } },
      },
    });
    for (const name of [
      'layers.rename',
      'fields.rename',
      'features.sort',
      'features.unique',
      'layers.split',
    ]) {
      expect(tools.find((tool) => tool.name === name)?.annotations.readOnlyHint, name).toBe(false);
    }
    expect(tools.find((tool) => tool.name === 'features.range')?.annotations.readOnlyHint).toBe(
      true,
    );
  } finally {
    await workspace.dispose();
  }
});

it('counts stable feature IDs without exposing attributes or invoking dataset object methods', () => {
  const size = vi.fn(() => {
    throw new Error('host method');
  });
  expect(
    summarizeOperationResult({
      layers: [{ featureIds: [1, '1'] }, { featureIds: Uint32Array.of(4, 5, 6), data: { size } }],
    }),
  ).toEqual({
    kind: 'dataset',
    layerCount: 2,
    layers: [{ features: 2 }, { features: 3 }],
  });
  expect(size).not.toHaveBeenCalled();
  expect(
    summarizeOperationResult({ layers: [null, 'bad', { featureIds: { length: '3' } }] }),
  ).toEqual({ kind: 'dataset', layerCount: 3, layers: [{}, {}, {}] });
  expect(
    summarizeOperationResult({ layers: Array.from({ length: 120 }, () => ({ featureIds: [] })) }),
  ).toEqual({
    kind: 'dataset',
    layerCount: 120,
    layers: Array.from({ length: 100 }, () => ({ features: 0 })),
  });
});

it('represents unchanged, committed and invalid writes separately without crossing the caller boundary', async () => {
  const { workspace, layer } = await rows();
  try {
    const work = workspace.operations;
    const before = workspace.features.snapshot(layer);
    const input = { layer, fields: { name: 'name' } };
    expect(await work.run('fields.rename', input)).toEqual({ changed: false });
    expect(workspace.features.snapshot(layer)).toEqual(before);
    const committed = await work.run('fields.rename', { layer, fields: { name: 'title' } });
    expect(committed.changed).toBe(true);
    if (committed.changed) {
      expect(committed.result.impact.sourceIds).toEqual([layer.sourceId]);
      expect(committed.result.commitId).toBeTruthy();
    }
    await expect(
      work.run('fields.rename', { layer, fields: { name: 'next' } }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', retryable: false });
    const current = workspace.features.snapshot(layer);
    expect(current.revision).toBeGreaterThan(before.revision);
    expect(workspace.features.get({ ...layer, featureId: 7 }).properties).toEqual({
      title: 'restricted',
    });
  } finally {
    await workspace.dispose();
  }
});
