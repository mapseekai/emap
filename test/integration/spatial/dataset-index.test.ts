import { createWorkspace } from '../../../src/runtime/presets/headless';
import { historyPlugin, mutationPlugin } from '../../../src/runtime/plugins/editing/mutation';
import { createArcUsage, usageOf } from '../../../src/domain/data/arc-usage';
import { nodeLinksOf } from '../../../src/engine/query/spatial/incidence';
import { buildNodeLinks } from '../../../src/domain/data/nodes';
import { describe, it, expect } from 'vitest';
import { createArcCollection } from '../../../src/domain/data/arcs';
import { usageBytes } from '../../../src/domain/data/arc-usage';
import type { DataLayer, VectorDataset } from '../../../src/domain/data/dataset';
import { DatasetSpatialIndex } from '../../../src/engine/query/spatial/dataset-index';
import { incidence } from '../../../src/engine/query/spatial/incidence';

function fixture(): VectorDataset {
  const base = { sourceId: 'a', name: 'rows', layout: 'XY' as const };
  const polygon: DataLayer = {
    ...base,
    id: 'area',
    geometry_type: 'polygon',
    featureIds: ['empty', 'donut'],
    shapes: {
      featureOffsets: Uint32Array.of(0, 0, 2),
      partOffsets: Uint32Array.of(0, 1, 2),
      arcIds: Int32Array.of(-1, 1),
    },
  };
  const line: DataLayer = {
    ...base,
    id: 'line',
    sourceId: 'b',
    geometry_type: 'polyline',
    featureIds: ['shared'],
    shapes: {
      featureOffsets: Uint32Array.of(0, 1),
      partOffsets: Uint32Array.of(0, 1),
      arcIds: Int32Array.of(0),
    },
  };
  const point: DataLayer = {
    ...base,
    id: 'points',
    geometry_type: 'point',
    featureIds: [0, 1, 2],
    shapes: {
      featureOffsets: Uint32Array.of(0, 0, 2, 3),
      xx: Float64Array.of(0, 4, 4),
      yy: Float64Array.of(0, 4, 4),
    },
  };
  return {
    kind: 'vector',
    id: 'dataset',
    name: 'test',
    info: {},
    layers: [polygon, line, point],
    arcs: createArcCollection(
      Uint32Array.of(5, 5),
      Float64Array.of(0, 10, 10, 0, 0, 2, 3, 3, 2, 2),
      Float64Array.of(0, 0, 10, 10, 0, 2, 2, 3, 3, 2),
    ),
  };
}

describe('continuous dataset queries', () => {
  it('reuses the grouped search for a very wide row even when only one arc intersects', () => {
    const dataset = fixture();
    const layer = dataset.layers[1];
    if (layer.geometry_type !== 'polyline') throw new Error('Expected line');
    const count = 100_000;
    const offsets = Uint32Array.from({ length: count + 1 }, (_, i) => i);
    layer.shapes = {
      featureOffsets: Uint32Array.of(0, count),
      partOffsets: offsets,
      arcIds: Int32Array.from({ length: count }, (_, i) => i),
    };
    dataset.layers = [layer];
    dataset.arcs = createArcCollection(
      new Uint32Array(count).fill(2),
      Float64Array.from({ length: 2 * count }, (_, i) => i >> 1),
      Float64Array.from({ length: 2 * count }, (_, i) => i % 2),
    );
    const index = new DatasetSpatialIndex(dataset);
    index.partition(layer, false);
    const pick = (arc: number) =>
      incidence(
        dataset,
        {
          datasetId: dataset.id,
          generation: 'v1',
          topologyRevision: 0,
          endpointId: 2 * arc,
        },
        { candidates: (x, y) => index.endpointCandidates(x, y) },
      );
    expect(pick(0).rows.get(layer.id)).toEqual([0]);
    const { queries } = index.stats();
    for (const arc of [20, 200, 1800, 4000, count - 1])
      expect([...pick(arc).vertices]).toEqual([[arc, [2 * arc]]]);
    expect(index.stats().queries).toBe(queries);
  });

  it.each([2, 5000])(
    'matches full incidence with %i repeated and reversed owners on one endpoint',
    (count) => {
      const dataset = fixture();
      const [polygon, line] = dataset.layers;
      if (line.geometry_type !== 'polyline') throw new Error('Expected lines');
      line.featureIds = Uint32Array.from({ length: count }, (_, i) => i + 1);
      line.shapes = {
        featureOffsets: Uint32Array.from({ length: count + 1 }, (_, i) => i),
        partOffsets: Uint32Array.from({ length: count + 1 }, (_, i) => i * 2),
        arcIds: Int32Array.from({ length: count * 2 }, (_, i) => (i % 2 ? 0 : -1)),
      };
      const index = new DatasetSpatialIndex(dataset);
      index.partition(polygon);
      index.prebuild(line);
      const target = {
        datasetId: dataset.id,
        generation: 'v1',
        topologyRevision: 0,
        endpointId: 0,
      };
      const local = incidence(dataset, target, {
        candidates: (x, y) => index.endpointCandidates(x, y),
      });
      expect(local.features).toHaveLength(count + 1);
      expect(usageBytes(dataset) > 0).toBe(count === 5000);
      expect(local).toEqual(incidence({ ...dataset }, target));
    },
  );

  it('includes both ends of a closed path but skips unused and nearly coincident endpoints', () => {
    const data = fixture();
    data.arcs = createArcCollection(
      Uint32Array.of(5, 5, 2, 2),
      Float64Array.of(0, 10, 10, 0, 0, 2, 3, 3, 2, 2, 0, 1, Number.MIN_VALUE, 1),
      Float64Array.of(0, 0, 10, 10, 0, 2, 2, 3, 3, 2, 0, 1, 0, 1),
    );
    const source = data.layers[1];
    if (source.geometry_type !== 'polyline') throw new Error('Expected a polyline');
    source.featureIds = ['shared', 'near'];
    source.shapes = {
      featureOffsets: Uint32Array.of(0, 1, 2),
      partOffsets: Uint32Array.of(0, 1, 2),
      arcIds: Int32Array.of(0, 3),
    };
    const candidates = () => [2, 0, 0, 1, 3];
    const target = { datasetId: data.id, generation: 'v1', topologyRevision: 0, endpointId: 1 };
    const result = incidence(data, target, { candidates });
    expect([...result.vertices]).toEqual([[0, [4, 0]]]);
    expect(result.features.map((f) => f.featureId)).toEqual(['donut', 'shared']);
    expect(() => incidence(data, { ...target, endpointId: 4 }, { candidates })).toThrow(
      'Inactive endpoint',
    );
    expect(result).toEqual(incidence(data, target));
  });
  it('packs repeated signed arc owners together and invalidates every affected path only once', () => {
    const data = fixture();
    const layer = data.layers[1];
    if (layer.geometry_type !== 'polyline') throw new Error('fixture');
    layer.featureIds = ['outer', 'inner', 'reverse', 'joined'];
    layer.shapes = {
      featureOffsets: Uint32Array.of(0, 1, 2, 3, 4),
      partOffsets: Uint32Array.of(0, 1, 2, 3, 5),
      arcIds: Int32Array.of(0, 1, -1, -1, 0),
    };
    const index = new DatasetSpatialIndex(data);
    const layout = index.partition(layer, false);
    expect(layout.chunkForRow[0]).toEqual(layout.chunkForRow[2]);
    expect(layout.chunkForRow[0]).not.toEqual(layout.chunkForRow[1]);
    expect(index.stats().groups).toBe(2);
    index.update(data, { arcs: [0] });
    expect(layout.versions[layout.chunkForRow[0]]).toBe(1);
    expect(layout.versions[layout.chunkForRow[3]]).toBe(1);
    expect(layout.versions[layout.chunkForRow[1]]).toBe(0);
    expect(index.partition(layer, true).order).toEqual(Uint32Array.of(0, 1, 2, 3));
    index.dispose();
  });
  it('preserves origin, holes, reversed zero, layer order and filters', () => {
    const data = fixture();
    const [area, line, points] = data.layers;
    const index = new DatasetSpatialIndex(data);
    expect(index.search(area, [2, 2, 3, 3])).toEqual([1]);
    expect(index.pick(area, 2.5, 2.5, 0)).toEqual([]);
    expect(index.pick(area, 6, 6, 0)[0]).toMatchObject({ row: 1, distance: 0 });
    expect(index.pick(area, 10, 0, 0)[0]).toMatchObject({ arcId: 0, offset: 1, endpoint: false });
    expect(index.pick(line, 5, 0.25, 0.5)[0]).toMatchObject({ row: 0, arcId: 0, distance: 0.25 });
    expect(index.pick(points, 4, 4, 0).map((hit) => hit.row)).toEqual([2, 1]);
    expect(index.pick(points, 4, 4, 0, (row) => row === 1)).toHaveLength(1);
    expect(index.search(points, [0, 0, 0, 0])).toEqual([1]);
  });
  it('publishes old and new locations and rejects stale rebuilds', () => {
    const data = fixture();
    const [area, line, points] = data.layers;
    const index = new DatasetSpatialIndex(data);
    index.search(area);
    index.search(line);
    index.search(points);
    index.searchArcs([0, 0, 10, 10]);
    const rebuild = index.prepareRebuild();
    if (!data.arcs || points.geometry_type !== 'point') throw new Error('fixture');
    data.arcs.xx[1] = 35;
    data.arcs.bb[2] = 35;
    points.shapes.xx[2] = 50;
    index.update(data, { arcs: [0], rows: new Map([[points.id, [2]]]) });
    expect(rebuild.publish()).toBe(false);
    expect(index.searchArcs([35, 0, 35, 0])).toEqual([0]);
    expect(index.search(line, [35, 0, 35, 0])).toEqual([0]);
    expect(index.search(area, [35, 0, 35, 0])).toEqual([1]);
    expect(index.search(points, [4, 4, 4, 4])).toEqual([1]);
    expect(index.search(points, [50, 4, 50, 4])).toEqual([2]);
    index.dispose();
    expect(index.stats().bytes).toBe(0);
  });
});

it('publishes private ownership deltas for a shared-edge split and keeps borrowed readers through undo and redo', async () => {
  const workspace = await createWorkspace({ plugins: [mutationPlugin, historyPlugin] });
  try {
    await workspace.addSources(
      ['west', 'east', 'rail'].map((id) => ({
        id,
        type: 'vector' as const,
        data: {
          type: 'Feature',
          id: 7,
          properties: {},
          geometry:
            id === 'rail'
              ? {
                  type: 'LineString',
                  coordinates: [
                    [1, 0],
                    [1, 1],
                  ],
                }
              : {
                  type: 'Polygon',
                  coordinates: [
                    [
                      [1, 0],
                      [1, 1],
                      [id === 'west' ? 0 : 2, 1],
                      [id === 'west' ? 0 : 2, 0],
                      [1, 0],
                    ],
                  ],
                },
        },
      })),
    );
    const { catalog } = workspace.ctx.workspaceData;
    const initial = catalog.state.layers.resolve('west').dataset;
    const old = usageOf(initial);
    const oldLinks = nodeLinksOf(initial);
    const west = { sourceId: 'west', dataLayerId: workspace.getSource('west')!.getLayers()[0].id };
    const boundary = catalog.state.layers.resolve('rail').layer;
    if (boundary.geometry_type !== 'polyline') throw new Error('Missing edge');
    const shared = boundary.shapes.arcIds[0];
    const owners = (dataset: VectorDataset) => {
      const result: string[] = [];
      usageOf(dataset).forEachFeature(shared, (layer) => result.push(layer.sourceId));
      return result.sort();
    };
    const verify = (expected: string[]) => {
      const dataset = catalog.state.layers.resolve('west').dataset;
      const full = createArcUsage(dataset);
      expect(nodeLinksOf(dataset)).toEqual(buildNodeLinks(dataset));
      for (let i = 0; i < dataset.arcs!.nn.length; i++) {
        const rows: string[] = [];
        usageOf(dataset).forEachFeature(i, (layer, row) => rows.push(layer.id + row));
        const scanned: string[] = [];
        full.forEachFeature(i, (layer, row) => scanned.push(layer.id + row));
        expect(rows).toEqual(scanned);
      }
      expect(owners(dataset)).toEqual(expected);
      return dataset;
    };
    const all = ['east', 'rail', 'west'];
    expect(owners(initial)).toEqual(all);
    await workspace.mutation.apply({
      base: [workspace.mutation.snapshot(west)],
      changes: [{ type: 'feature.translate', target: west, ids: [7], delta: [-0.5, 0] }],
    });
    const split = verify(['east', 'rail']);
    expect(usageOf(split).base).toBe(old.base);
    expect(owners(initial)).toEqual(all);
    expect(nodeLinksOf(split)).not.toBe(oldLinks);
    await workspace.history.undoAsync();
    verify(all);
    await workspace.history.redoAsync();
    verify(['east', 'rail']);
    expect(owners(initial)).toEqual(all);
  } finally {
    await workspace.dispose();
  }
});
