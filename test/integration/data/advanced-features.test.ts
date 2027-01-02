import { defaultDataAdapters as adapters } from '../../../src/runtime/plugins/data/adapters';
import { describe, expect, it } from 'vitest';
import { planAdvancedEdit } from '../../../src/engine/editing/advanced/index';
import { applyFeatureChanges } from '../../../src/engine/editing/advanced/features';
import {
  buildVectorDataset,
  stageGeoJSON,
  featureGeometry,
  layerToGeoJSON,
} from '../../../src/engine/data/vector';
import { projectPositions } from '../../../src/engine/data/project';
import { parseCRS } from '../../../src/domain/geo/crs/crs';
import { createArcUsage } from '../../../src/domain/data/arc-usage';
const target = { sourceId: 'roads', dataLayerId: 'primary' };
const options = { sourceId: target.sourceId, layerId: target.dataLayerId, name: 'roads' };
const config = { id: 'd', name: 'streets', info: { crs: parseCRS(4326) } };
const line = {
  type: 'LineString',
  coordinates: [
    [0, 0],
    [4, 0],
  ],
};
const point = { type: 'Point', coordinates: [10, 20] };
const feature = (id: string | number, geometry: object | null) => ({
  type: 'Feature',
  id,
  geometry,
  properties: { label: String(id) },
});
function records(...features: unknown[]) {
  return stageGeoJSON({ type: 'FeatureCollection', features }, options);
}

describe('ordered private edits', () => {
  it('applies split, append, removal and reordering in ID space with aligned independent properties', async () => {
    const base = await buildVectorDataset({
      adapters,
      ...config,
      staged: [records(feature(900, line), feature('empty', null), feature(4, line))],
    });
    const original = layerToGeoJSON(base.layers[0], base.arcs);
    const split = await planAdvancedEdit(
      base,
      base.layers[0],
      {
        type: 'splitSelected',
        target,
        featureIds: [4],
        cutter: { type: 'point', coordinates: [1, 0] },
      },
      undefined,
      adapters,
    );
    const output = await applyFeatureChanges(
      base,
      [
        ...split.filter(
          (item) => item.type === 'feature.replace' || item.type === 'feature.insert',
        ),
        { type: 'feature.delete', target: { ...target, featureId: 900 } },
        { type: 'feature.reorder', target, ids: [901, 'empty', 4] },
      ],
      undefined,
      adapters,
    );
    const layer = output.dataset.layers[0];
    expect(output.added).toEqual([{ ...target, featureId: 901 }]);
    expect(output.changed).toEqual(
      expect.arrayContaining(['rows', 'geometry', 'topology', 'attributes']),
    );
    expect(layer.featureIds).toEqual([901, 'empty', 4]);
    expect(layer.data?.getRecords()).toEqual([{ label: '4' }, { label: 'empty' }, { label: '4' }]);
    expect(layer.data?.getRecordAt(0)).not.toBe(layer.data?.getRecordAt(2));
    expect(featureGeometry(layer, 0, output.dataset.arcs)).toEqual({
      type: 'LineString',
      coordinates: [
        [0, 0],
        [1, 0],
      ],
    });
    expect(featureGeometry(layer, 1, output.dataset.arcs)).toBeNull();
    expect(featureGeometry(layer, 2, output.dataset.arcs)).toEqual({
      type: 'LineString',
      coordinates: [
        [1, 0],
        [4, 0],
      ],
    });
    expect(layerToGeoJSON(base.layers[0], base.arcs)).toEqual(original);
    const deleted = await applyFeatureChanges(
      output.dataset,
      [{ type: 'feature.delete', target: { ...target, featureId: 901 } }],
      undefined,
      adapters,
    );
    const inserted = await applyFeatureChanges(
      deleted.dataset,
      [{ type: 'feature.insert', target, geometry: line, properties: { label: 'new' } }],
      undefined,
      adapters,
    );
    expect(inserted.added[0].featureId).toBe(902);
  });
  it('retains other layers and topology when changing point rows or the path row order', async () => {
    const points = stageGeoJSON(feature('p', point), { ...options, layerId: 'points' });
    const base = await buildVectorDataset({
      adapters,
      ...config,
      staged: [records(feature('x', line), feature('y', null)), points],
    });
    const edit = await applyFeatureChanges(
      base,
      [{ type: 'feature.reorder', target, ids: ['y', 'x'] }],
      undefined,
      adapters,
    );
    expect(edit.dataset.arcs).toBe(base.arcs);
    expect(edit.dataset.layers[1]).toBe(base.layers[1]);
    expect(edit.changed).toEqual(['rows']);
    const after = await applyFeatureChanges(
      edit.dataset,
      [
        {
          type: 'feature.replace',
          target: { sourceId: 'roads', dataLayerId: 'points', featureId: 'p' },
          geometry: {
            type: 'MultiPoint',
            coordinates: [
              [1, 2],
              [2, 3],
            ],
          },
        },
      ],
      undefined,
      adapters,
    );
    expect(after.dataset.arcs).toBe(base.arcs);
    expect(after.dataset.layers[0]).toBe(edit.dataset.layers[0]);
    expect(after.changed).toEqual(['geometry']);
    expect(featureGeometry(after.dataset.layers[1], 0)).toEqual({
      type: 'MultiPoint',
      coordinates: [
        [1, 2],
        [2, 3],
      ],
    });
    expect(featureGeometry(base.layers[1], 0)).toEqual(point);
  });
  it('rejects invalid mutations without publishing a private partial result', async () => {
    const base = await buildVectorDataset({
      adapters,
      ...config,
      staged: [records(feature('id', point))],
    });
    const ref = { ...target, featureId: 'id' };
    const result = await applyFeatureChanges(
      base,
      [{ type: 'feature.replace', target: ref, geometry: point }],
      undefined,
      adapters,
    );
    expect(result.dataset).toBe(base);
    const invalid = [
      { type: 'feature.reorder', target, ids: ['stale'] },
      { type: 'feature.replace', target: ref, geometry: line },
      { type: 'feature.delete', target: { ...ref, sourceId: 'foreign' } },
    ] as const;
    for (const entry of invalid)
      await expect(applyFeatureChanges(base, [entry], undefined, adapters)).rejects.toThrow();
    await expect(
      applyFeatureChanges(
        base,
        [
          { type: 'feature.delete', target: ref },
          { type: 'feature.delete', target: ref },
        ],
        undefined,
        adapters,
      ),
    ).rejects.toThrow();
    await expect(applyFeatureChanges(base, [], AbortSignal.abort(), adapters)).rejects.toThrow();
    expect(base.layers[0].featureIds).toEqual(['id']);
    expect(base.layers[0].metadata).toBeUndefined();
  });
  it('jointly shares directed path boundaries after inserting private path features', async () => {
    const base = await buildVectorDataset({
      adapters,
      ...config,
      staged: [records(feature('base', line))],
    });
    const result = await applyFeatureChanges(
      base,
      [
        {
          type: 'feature.insert',
          target,
          properties: { label: 'r' },
          geometry: {
            type: 'LineString',
            coordinates: [
              [4, 0],
              [0, 0],
            ],
          },
        },
      ],
      undefined,
      adapters,
    );
    const usage = createArcUsage(result.dataset);
    expect(usage.isShared(0)).toBe(true);
    expect([...usage.references(0)]).toEqual([0, ~1]);
  });
  it('projects display positions while retaining input and exits on cancellation or missing CRS', async () => {
    const wgs = parseCRS(4326);
    const mercator = parseCRS(3857);
    const result = await projectPositions(
      wgs,
      mercator,
      [
        [116.39, 39.9],
        [0, 0],
      ],
      undefined,
      adapters,
    );
    const restored = await projectPositions(mercator, wgs, result, undefined, adapters);
    expect(restored[0][0]).toBeCloseTo(116.39, 8);
    expect(restored[0][1]).toBeCloseTo(39.9, 8);
    await expect(
      projectPositions(wgs, mercator, [[NaN, 0]], undefined, adapters),
    ).rejects.toThrow();
    await expect(
      projectPositions(wgs, mercator, [[1, 2]], AbortSignal.abort(), adapters),
    ).rejects.toThrow();
    await expect(
      projectPositions({ type: 'unknown', coordinateSystem: null }, wgs, [], undefined, adapters),
    ).rejects.toThrow();
  });
});
