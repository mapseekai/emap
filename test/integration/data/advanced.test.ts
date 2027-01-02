import { mutationPlugin } from '../../../src/runtime/plugins/editing/mutation';
import { createWorkspace } from '../../../src/runtime/presets/headless';
import { defaultDataAdapters as adapters } from '../../../src/runtime/plugins/data/adapters';
import { describe, expect, it } from 'vitest';
import type { XY } from '../../../src/domain/data/dataset';
import type { AdvancedEdit } from '../../../src/domain/edit/advanced';
import { planAdvancedEdit } from '../../../src/engine/editing/advanced';
import { stageGeoJSON, buildVectorDataset, layerToGeoJSON } from '../../../src/engine/data/vector';

const target = { sourceId: 'districts', dataLayerId: 'a' };
const shell: XY[] = [
  [0, 0],
  [4, 0],
  [4, 4],
  [0, 4],
  [0, 0],
];
const hole: XY[] = [
  [1, 1],
  [1, 2],
  [2, 2],
  [2, 1],
  [1, 1],
];
const line: XY[] = [
  [0, 0],
  [4, 0],
];
const feature = (id: number | string, type: string, coordinates: unknown) => ({
  type: 'Feature',
  id,
  properties: { name: id },
  geometry: { type, coordinates },
});
function staged(id: string, sourceId: string, ...features: unknown[]) {
  return stageGeoJSON(
    { type: 'FeatureCollection', features },
    { name: 'duplicate', layerId: id, sourceId },
  );
}
async function setup(...features: unknown[]) {
  const owner = staged('a', 'districts', ...features);
  const overlay = feature('unrelated', 'Polygon', [
    [
      [-1, -1],
      [7, -1],
      [7, 7],
      [-1, 7],
      [-1, -1],
    ],
  ]);
  const dataset = await buildVectorDataset({
    adapters,
    id: 'd',
    name: 'test',
    info: {},
    staged: [owner, staged('b', 'districts', overlay), staged('c', 'world', overlay)],
  });
  const layer = dataset.layers[0];
  const edit = (input: AdvancedEdit) =>
    planAdvancedEdit(dataset, layer, input, undefined, adapters);
  return { dataset, layer, edit };
}
describe('advanced plans scoped to one stable native layer', () => {
  it('adds, removes and fills only complete internal rings', async () => {
    const { edit, dataset, layer } = await setup(feature('A', 'Polygon', [shell]));
    const before = layerToGeoJSON(layer, dataset.arcs);
    const add = await edit({ type: 'addRing', target, ring: hole });
    expect(add).toMatchObject([
      {
        type: 'feature.replace',
        target: { ...target, featureId: 'A' },
        geometry: { type: 'Polygon', coordinates: [shell, hole] },
      },
    ]);
    expect(layerToGeoJSON(layer, dataset.arcs)).toEqual(before);
    await expect(
      edit({
        type: 'addRing',
        target,
        ring: [
          [1, 1],
          [2, 1],
          [1, -1],
          [1, 1],
        ],
      }),
    ).rejects.toThrow();
    const withHole = await setup(feature('A', 'Polygon', [shell, hole]));
    const remove = await withHole.edit({ type: 'deleteRing', target, point: [1.5, 1.5] });
    expect(remove).toMatchObject([
      {
        type: 'feature.replace',
        target: { ...target, featureId: 'A' },
        geometry: { coordinates: [shell] },
      },
    ]);
    const fill = await withHole.edit({ type: 'fillRing', target, point: [1.5, 1.5] });
    expect(fill).toMatchObject([
      {
        type: 'feature.insert',
        target,
        geometry: { type: 'Polygon', coordinates: [hole.slice().reverse()] },
      },
    ]);
    await expect(withHole.edit({ type: 'deleteRing', target, point: [3, 3] })).rejects.toThrow();
  });
  it('adds a detached component to the selected stable key and resolves deletion by distance', async () => {
    const { edit } = await setup(
      feature('B', 'LineString', [
        [6, 1],
        [7, 1],
      ]),
      feature('A', 'LineString', line),
    );
    const added = await edit({
      type: 'addPart',
      target,
      featureId: 'A',
      coordinates: [
        [0, 3],
        [4, 3],
      ],
    });
    expect(added).toMatchObject([
      {
        type: 'feature.replace',
        target: { ...target, featureId: 'A' },
        geometry: {
          type: 'MultiLineString',
          coordinates: [
            line,
            [
              [0, 3],
              [4, 3],
            ],
          ],
        },
      },
    ]);
    const deleted = await edit({ type: 'deletePart', target, point: [6.5, 1.01], tolerance: 0.02 });
    expect(deleted).toEqual([{ type: 'feature.delete', target: { ...target, featureId: 'B' } }]);
    await expect(
      edit({ type: 'deletePart', target, point: [6.5, 1.01], tolerance: 0.001 }),
    ).rejects.toThrow();
    await expect(
      edit({ type: 'addPart', target, featureId: 'missing', coordinates: line }),
    ).rejects.toThrow();
  });
  it('splits a line by a point with the first stable ID and matching attributes', async () => {
    const { edit, layer, dataset } = await setup(feature('A', 'LineString', line));
    const original = dataset.arcs?.xx.slice();
    const changes = await edit({
      type: 'splitSelected',
      target,
      featureIds: ['A'],
      cutter: { type: 'point', coordinates: [2, 0] },
    });
    expect(changes).toMatchObject([
      {
        type: 'feature.replace',
        target: { ...target, featureId: 'A' },
        geometry: {
          type: 'LineString',
          coordinates: [
            [0, 0],
            [2, 0],
          ],
        },
      },
      {
        type: 'feature.insert',
        target,
        properties: { name: 'A' },
        geometry: {
          type: 'LineString',
          coordinates: [
            [2, 0],
            [4, 0],
          ],
        },
      },
    ]);
    expect(dataset.arcs?.xx).toEqual(original);
    expect(layer.featureIds).toEqual(['A']);
  });
  it('applies a reshape only to selected stable features when a sketch crosses two lines', async () => {
    const workspace = await createWorkspace({ plugins: [mutationPlugin] });
    try {
      const input = {
        type: 'FeatureCollection',
        features: [0, 0.5].map((y, id) =>
          feature(id, 'LineString', [
            [0, y],
            [4, y],
          ]),
        ),
      };
      const sourceId = 'lines';
      await workspace.addSource(sourceId, { type: 'vector', data: input });
      const dataLayerId = workspace.getSource(sourceId)!.getLayers()[0].id;
      const operation = {
        type: 'reshapeSelected' as const,
        target: { sourceId, dataLayerId },
        line: [
          [1, -1],
          [1, 1],
          [3, 1],
          [3, -1],
        ] satisfies XY[],
      };
      for (const featureIds of [[], [8], [0, 0]])
        await expect(workspace.mutation.advanced({ ...operation, featureIds })).rejects.toThrow();
      await workspace.mutation.advanced({ ...operation, featureIds: [0] });
      const output = JSON.parse(
        new TextDecoder().decode(await workspace.sources.exportSource(sourceId)),
      ) as { features: { geometry: unknown; id: string | number }[] };
      expect(output.features[0].geometry).not.toEqual(input.features[0].geometry);
      expect(output.features[1].geometry).toEqual(input.features[1].geometry);
      expect(output.features.map((row) => row.id)).toEqual([0, 1]);
    } finally {
      await workspace.dispose();
    }
  });

  it('splits polygon faces and reshapes a line across two distinct contacts', async () => {
    const polygon = await setup(feature('A', 'Polygon', [shell]));
    const pieces = await polygon.edit({
      type: 'splitSelected',
      target,
      featureIds: ['A'],
      cutter: {
        type: 'polyline',
        coordinates: [
          [2, -1],
          [2, 5],
        ],
      },
    });
    expect(pieces).toHaveLength(2);
    const lineResult = await setup(
      feature('L', 'LineString', line),
      feature('skip', 'LineString', [
        [0, 0.5],
        [4, 0.5],
      ]),
    );
    const reshape = await lineResult.edit({
      type: 'reshapeSelected',
      target,
      featureIds: ['L'],
      line: [
        [1, -1],
        [1, 1],
        [3, 1],
        [3, -1],
      ],
    });
    expect(reshape).toHaveLength(1);
    expect(reshape).toMatchObject([
      {
        type: 'feature.replace',
        target: { ...target, featureId: 'L' },
        geometry: {
          type: 'LineString',
          coordinates: [
            [0, 0],
            [1, 0],
            [1, 1],
            [3, 1],
            [3, 0],
            [4, 0],
          ],
        },
      },
    ]);
  });
  it('stops a pending merge before invoking the loaded editing backend', async () => {
    const { dataset, layer } = await setup(
      feature('west', 'LineString', line),
      feature('east', 'LineString', [
        [4, 0],
        [8, 0],
      ]),
    );
    const controller = new AbortController();
    let dissolved = false;
    const request: AdvancedEdit = { type: 'mergeSelected', target, featureIds: ['west', 'east'] };
    await expect(
      planAdvancedEdit(dataset, layer, request, controller.signal, {
        ...adapters,
        async editPaths(dataset, layer) {
          const session = await adapters.editPaths(dataset, layer);
          controller.abort();
          return {
            ...session,
            dissolve(rows) {
              dissolved = true;
              return session.dissolve(rows);
            },
          };
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(dissolved).toBe(false);
  });
  it('merges adjacent polygon faces with the donor identity', async () => {
    const other = [
      [4, 0],
      [8, 0],
      [8, 4],
      [4, 4],
      [4, 0],
    ];
    const { edit } = await setup(
      feature('west', 'Polygon', [shell]),
      feature('east', 'Polygon', [other]),
    );
    const result = await edit({
      type: 'mergeSelected',
      target,
      featureIds: ['east', 'west'],
      attributeSource: 'west',
    });
    expect(result).toMatchObject([
      {
        type: 'feature.replace',
        target: { ...target, featureId: 'west' },
        geometry: { type: 'Polygon' },
      },
      { type: 'feature.delete', target: { ...target, featureId: 'east' } },
    ]);
  });
  it('adds only faces newly enclosed by the sketch and the chosen layer', async () => {
    const { edit } = await setup(feature('west', 'Polygon', [shell]));
    const output = await edit({
      type: 'autoCompletePolygon',
      target,
      line: [
        [4, 1],
        [6, 1],
        [6, 3],
        [4, 3],
      ],
    });
    expect(output).toMatchObject([
      {
        type: 'feature.insert',
        target,
        properties: { name: 'west' },
        geometry: { type: 'Polygon' },
      },
    ]);
  });
  it('rejects stale layer objects, overlapping wrong scopes, shared boundaries and cancellation', async () => {
    const data = staged('a', 'districts', feature('A', 'Polygon', [shell]));
    const shared = staged(
      'east',
      'borders',
      feature('B', 'LineString', [
        [4, 0],
        [4, 4],
      ]),
    );
    const ds = await buildVectorDataset({
      adapters,
      id: 'd',
      name: 'test',
      info: {},
      staged: [data, shared],
    });
    const layer = ds.layers[0];
    const request: AdvancedEdit = { type: 'deletePart', point: [1, 1], target };
    await expect(
      planAdvancedEdit(ds, { ...layer }, request, undefined, adapters),
    ).rejects.toThrow();
    await expect(
      planAdvancedEdit(
        ds,
        layer,
        { ...request, target: { ...target, sourceId: 'borders' } },
        undefined,
        adapters,
      ),
    ).rejects.toThrow();
    await expect(planAdvancedEdit(ds, layer, request, undefined, adapters)).rejects.toThrow(
      'Shared arc',
    );
    await expect(
      planAdvancedEdit(ds, layer, request, AbortSignal.abort(), adapters),
    ).rejects.toThrow();
  });
});
