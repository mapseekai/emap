import { describe, it, expect, vi } from 'vitest';
import { parseCRS } from '../../../src/domain/geo/crs/crs';
import { allocateFeatureIds } from '../../../src/domain/data/identity';
import { captureVector, resolveReplacement } from '../../../src/engine/data/replacements';
import { buildVectorDataset, stageGeoJSON } from '../../../src/engine/data/vector';
import { defaultDataAdapters as adapters } from '../../../src/runtime/plugins/data/adapters';
import type { AssetRef } from '../../../src/domain/snapshots/workspace';

const result: AssetRef = { kind: 'asset', format: 'vector', path: 'analysis-37' };
function source(id: string, code: number) {
  const staged = stageGeoJSON(
    {
      type: 'Feature',
      id: code,
      properties: { value: 2, extra: { path: ['initial'] } },
      geometry: {
        type: 'LineString',
        coordinates: [
          [0, 0],
          [2, 1],
        ],
      },
    },
    { sourceId: id, layerId: id, name: id },
  );
  return staged;
}
function fixture() {
  return buildVectorDataset({
    id: 'target',
    name: 'input',
    staged: [source('A', 101), source('B', 1)],
    info: { crs: parseCRS(4326) },
    adapters,
  });
}
describe('private native replacement assets', () => {
  it('detaches native source input synchronously, keeping the original directory and owners', async () => {
    const incoming = await fixture();
    const keys = incoming.layers.map(({ id, sourceId }) => [sourceId, id]);
    const snapshot = captureVector(incoming);
    expect(incoming.layers.map(({ id, sourceId }) => [sourceId, id])).toEqual(keys);
    expect(snapshot.layers.map(({ id, sourceId }) => [sourceId, id])).toEqual(keys);
    expect(snapshot.layers[0]).not.toBe(incoming.layers[0]);
    expect(snapshot.info).not.toBe(incoming.info);
    expect(snapshot.arcs?.bb.buffer).not.toBe(incoming.arcs?.bb.buffer);
    const row = incoming.layers[0].data?.getRecordAt(0);
    if (!row || !incoming.arcs) throw new Error('Invalid path');
    row.extra = 'changed';
    incoming.arcs.xx[0] = 99;
    incoming.layers[0].id = 'external';
    expect(snapshot.layers[0].id).toBe('A');
    expect(snapshot.layers[0].data?.getRecordAt(0)).toMatchObject({ extra: { path: ['initial'] } });
    expect(snapshot.arcs?.xx[0]).toBe(0);
    expect(() => captureVector(incoming)).toThrow();
    for (const bad of [
      null,
      42,
      { kind: 'raster' },
      { ...incoming, info: null },
      { ...incoming, layers: [] },
    ])
      expect(() => captureVector(bad)).toThrow();
  });
  it('copies all columns and nested records, retaining stable owners and ID allocation after deletions', async () => {
    const base = await fixture();
    const incoming = await fixture();
    base.layers[0].metadata = { featureIdHighWater: 800 };
    incoming.layers[0].featureIds = [2];
    incoming.layers.reverse();
    const resolver = vi.fn(() => incoming);
    const draft = await resolveReplacement(base, result, resolver);
    expect(resolver).toHaveBeenCalledExactlyOnceWith({
      datasetId: 'target',
      assetId: 'analysis-37',
      signal: undefined,
    });
    expect(draft.layers.map((l) => l.id)).toEqual(['A', 'B']);
    expect(allocateFeatureIds(draft.layers[0], 1)).toEqual([801]);
    expect(base.layers[0].metadata?.featureIdHighWater).toBe(800);
    const before = draft.layers[0].data?.getRecordAt(0);
    const input = incoming.layers[1].data?.getRecordAt(0);
    if (!before || !input || !draft.arcs || !incoming.arcs)
      throw new Error('Missing private result');
    expect(before.extra).not.toBe(input.extra);
    input.extra = null;
    expect(before.extra).toEqual({ path: ['initial'] });
    incoming.arcs.xx[0] = 99;
    expect(draft.arcs.xx[0]).toBe(0);
    expect(base.arcs?.xx[0]).toBe(0);
    expect(draft.arcs.nn.buffer).not.toBe(incoming.arcs.nn.buffer);
    expect(draft.layers[0].featureIds).not.toBe(incoming.layers[1].featureIds);
    const left = draft.layers[0],
      right = incoming.layers[1];
    if (left.geometry_type !== 'polyline' || right.geometry_type !== 'polyline')
      throw new Error('Missing paths');
    expect(left.shapes.arcIds.buffer).not.toBe(right.shapes.arcIds.buffer);
  });
  it('rejects location selectors and unsupported formats before resolver invocation', async () => {
    const base = await fixture();
    const read = vi.fn(() => base);
    await expect(resolveReplacement(base, result, undefined)).rejects.toMatchObject({
      code: 'CAPABILITY_UNAVAILABLE',
    });
    for (const path of [
      '../../roads',
      'https://example.invalid/test',
      '/etc/config',
      'folder/file',
      'file://c',
      'scheme:asset',
      'a%2fb',
      '',
    ])
      await expect(
        resolveReplacement(base, { kind: 'asset', format: 'vector', path }, read),
      ).rejects.toThrow();
    await expect(
      resolveReplacement(base, { kind: 'asset', format: 'zip', path: 'archive' }, read),
    ).rejects.toThrow();
    await expect(
      resolveReplacement(
        base,
        {
          kind: 'resource',
          format: 'vector',
          locator: { connectionId: 'host', resourceId: 'roads', mode: 'linked' },
        },
        read,
      ),
    ).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });
  it('rejects stale schema, missing owners and invalid bounds, keys, CRS or offsets before publication', async () => {
    const base = await fixture();
    const incoming = await fixture();
    const layer = incoming.layers[0];
    for (const next of [
      { ...incoming, id: 'other' },
      {
        ...incoming,
        layers: [
          { ...layer, fields: [{ name: 'value', type: 'string' as const }] },
          incoming.layers[1],
        ],
      },
      {
        ...incoming,
        layers: [
          { ...layer, fields: [{ name: 'mandatory', type: 'string' as const, nullable: false }] },
          incoming.layers[1],
        ],
      },
      { ...incoming, layers: [{ ...layer, name: '' }, incoming.layers[1]] },
      { ...incoming, layers: [layer] },
      { ...incoming, layers: [layer, layer] },
      { ...incoming, layers: [{ ...layer, sourceId: 'B' }, incoming.layers[1]] },
      { ...incoming, layers: [{ ...layer, featureIds: [NaN] }, incoming.layers[1]] },
      {
        ...incoming,
        layers: [{ ...layer, metadata: { featureIdHighWater: 1.5 } }, incoming.layers[1]],
      },
      { ...incoming, info: { crs: parseCRS(3857) } },
      { ...incoming, arcs: undefined },
    ])
      await expect(resolveReplacement(base, result, () => next)).rejects.toThrow();
    if (layer.geometry_type !== 'polyline' || !incoming.arcs) throw new Error('Expected path');
    incoming.arcs.bb[0] = 768;
    await expect(resolveReplacement(base, result, () => incoming)).rejects.toThrow();
    incoming.arcs.bb[0] = 0;
    layer.shapes.partOffsets[1] = 0;
    await expect(resolveReplacement(base, result, () => incoming)).rejects.toThrow();
    expect(base.arcs?.bb[0]).toBe(0);
    const abort = new AbortController();
    await expect(
      resolveReplacement(
        base,
        result,
        () => {
          abort.abort();
          return base;
        },
        abort.signal,
      ),
    ).rejects.toThrow();
  });
});
