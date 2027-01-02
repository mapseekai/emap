import { describe, expect, it, vi } from 'vitest';
import {
  getDefaultMapshaperAdapter,
  type MapshaperAdapter,
} from '../../../integrations/mapshaper/adapter';
import type { MapshaperDataset, PathShape } from '../../../shared/types/mapshaper-types';
import { SplitGeometryValidationError } from './split-selected-error';
import { splitSelectedPolylines } from './split-selected-line';

const FIXTURE_NAME = 'selected-polyline-split.geojson';

async function importLines(coordinates: unknown[]): Promise<MapshaperDataset> {
  return getDefaultMapshaperAdapter().runImport(`-i "${FIXTURE_NAME}"`, {
    [FIXTURE_NAME]: JSON.stringify({
      type: 'FeatureCollection',
      features: coordinates.map((line, id) => ({
        type: 'Feature',
        properties: { id },
        geometry: { type: 'LineString', coordinates: line },
      })),
    }),
  });
}

function replaceFixtureShapeWithPieces(
  layer: NonNullable<MapshaperDataset['layers'][number]>,
  pieces: PathShape[],
): void {
  const shapeIndex = layer.shapes!.findIndex((shape) => shape !== null);
  const sourceRecord = layer.data?.getRecordAt?.(shapeIndex) ?? {};
  layer.shapes!.splice(shapeIndex, 1, ...pieces);
  const records = pieces.map(() => ({ ...sourceRecord }));
  layer.data!.getRecords?.().splice(shapeIndex, 1, ...records);
}

function exportLineCoordinates(dataset: MapshaperDataset): unknown[] {
  const file = getDefaultMapshaperAdapter().exportFileContent(dataset, { format: 'geojson' })[0]!;
  const collection = JSON.parse(String(file.content)) as GeoJSON.FeatureCollection;
  return collection.features
    .filter((feature) => feature.properties?.id !== undefined)
    .map((feature) => {
      if (feature.geometry.type === 'GeometryCollection')
        throw new Error('Unexpected geometry collection in line fixture');
      return feature.geometry.coordinates;
    });
}

describe('splitSelectedPolylines', () => {
  it('splits an interior point into exact path pieces', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [10, 0],
      ],
    ]);

    const result = splitSelectedPolylines(
      dataset,
      0,
      new Set([0]),
      { type: 'point', coordinates: [5, 0] },
      adapter,
    );

    expect(result).toHaveLength(1);
    expect(result[0]!.pieces).toHaveLength(2);
    replaceFixtureShapeWithPieces(dataset.layers[0]!, result[0]!.pieces);
    expect(exportLineCoordinates(dataset)).toEqual([
      [
        [0, 0],
        [5, 0],
      ],
      [
        [5, 0],
        [10, 0],
      ],
    ]);
  });

  it('splits at an existing interior vertex', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [5, 0],
        [10, 0],
      ],
    ]);

    const result = splitSelectedPolylines(
      dataset,
      0,
      new Set([0]),
      { type: 'point', coordinates: [5, 0] },
      adapter,
    );

    expect(result[0]!.pieces).toHaveLength(2);
    replaceFixtureShapeWithPieces(dataset.layers[0]!, result[0]!.pieces);
    expect(exportLineCoordinates(dataset)).toEqual([
      [
        [0, 0],
        [5, 0],
      ],
      [
        [5, 0],
        [10, 0],
      ],
    ]);
  });

  it.each([[[0, 0]], [[10, 0]]] as const)(
    'keeps an endpoint cutter (%j) as an on-path no-op',
    async (coordinates) => {
      const adapter = getDefaultMapshaperAdapter();
      const dataset = await importLines([
        [
          [0, 0],
          [10, 0],
        ],
      ]);

      const result = splitSelectedPolylines(
        dataset,
        0,
        new Set([0]),
        { type: 'point', coordinates: [coordinates[0], coordinates[1]] },
        adapter,
      );

      expect(result).toEqual([]);
    },
  );

  it('rejects a visibly off-path point after one projection per segment', async () => {
    const baseAdapter = getDefaultMapshaperAdapter();
    const adapter = Object.create(baseAdapter) as MapshaperAdapter;
    const project = vi.fn(baseAdapter.findClosestPointOnSeg);
    adapter.findClosestPointOnSeg = project;
    const dataset = await importLines([
      [
        [0, 0],
        [5, 0],
        [10, 0],
      ],
    ]);

    let failure: unknown;
    try {
      splitSelectedPolylines(
        dataset,
        0,
        new Set([0]),
        { type: 'point', coordinates: [5, 0.001] },
        adapter,
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(SplitGeometryValidationError);
    expect(failure).toMatchObject({
      field: 'cutter',
      reason: 'Point cutter is not on a selected path',
    });
    expect(project).toHaveBeenCalledTimes(2);
  });

  it('accepts arithmetic epsilon but rejects a visible offset', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [1, 1],
      ],
    ]);

    const accepted = splitSelectedPolylines(
      dataset,
      0,
      new Set([0]),
      {
        type: 'point',
        coordinates: [0.1 + 0.2, 0.3],
      },
      adapter,
    );
    expect(accepted[0]!.pieces).toHaveLength(2);

    expect(() =>
      splitSelectedPolylines(
        dataset,
        0,
        new Set([0]),
        { type: 'point', coordinates: [0.3, 0.300001] },
        adapter,
      ),
    ).toThrow(SplitGeometryValidationError);
  });

  it('splits only the touched multipart path into independent non-empty features', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [10, 0],
      ],
      [
        [20, 0],
        [30, 0],
      ],
    ]);
    const layer = dataset.layers[0]!;
    layer.shapes![0] = [
      [...(layer.shapes![0] as PathShape)[0]!],
      [...(layer.shapes![1] as PathShape)[0]!],
    ];
    layer.shapes!.splice(1, 1);
    layer.data!.getRecords?.().splice(1, 1);

    const result = splitSelectedPolylines(
      dataset,
      0,
      new Set([0]),
      { type: 'point', coordinates: [5, 0] },
      adapter,
    );

    expect(result[0]!.pieces).toHaveLength(3);
    replaceFixtureShapeWithPieces(layer, result[0]!.pieces);
    expect(exportLineCoordinates(dataset)).toEqual([
      [
        [0, 0],
        [5, 0],
      ],
      [
        [5, 0],
        [10, 0],
      ],
      [
        [20, 0],
        [30, 0],
      ],
    ]);
  });

  it('nodes a crossing cutter line and partitions at every crossing', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [10, 0],
        [20, 0],
        [30, 0],
      ],
    ]);

    const result = splitSelectedPolylines(
      dataset,
      0,
      new Set([0]),
      {
        type: 'polyline',
        coordinates: [
          [5, -5],
          [5, 5],
          [15, 5],
          [15, -5],
          [25, -5],
          [25, 5],
        ],
      },
      adapter,
    );

    expect(result[0]!.pieces).toHaveLength(4);
    replaceFixtureShapeWithPieces(dataset.layers[0]!, result[0]!.pieces);
    expect(exportLineCoordinates(dataset)).toEqual([
      [
        [0, 0],
        [5, 0],
      ],
      [
        [5, 0],
        [10, 0],
        [15, 0],
      ],
      [
        [15, 0],
        [20, 0],
        [25, 0],
      ],
      [
        [25, 0],
        [30, 0],
      ],
    ]);
  });

  it('deduplicates coincident cutter intersections and filters zero-length fragments', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [10, 0],
      ],
    ]);

    const result = splitSelectedPolylines(
      dataset,
      0,
      new Set([0]),
      {
        type: 'polyline',
        coordinates: [
          [5, -5],
          [5, 5],
          [5, -5],
        ],
      },
      adapter,
    );

    expect(result[0]!.pieces).toHaveLength(2);
    replaceFixtureShapeWithPieces(dataset.layers[0]!, result[0]!.pieces);
    expect(exportLineCoordinates(dataset)).toEqual([
      [
        [0, 0],
        [5, 0],
      ],
      [
        [5, 0],
        [10, 0],
      ],
    ]);
  });

  it.each([
    [
      'target endpoint',
      [
        [0, -5],
        [0, 5],
      ],
    ],
    [
      'tangent contact',
      [
        [5, 0],
        [5, 5],
      ],
    ],
    [
      'collinear overlap',
      [
        [2, 0],
        [8, 0],
      ],
    ],
  ] as const)('ignores a %s line cutter contact', async (_name, coordinates) => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [10, 0],
      ],
    ]);

    expect(
      splitSelectedPolylines(
        dataset,
        0,
        new Set([0]),
        { type: 'polyline', coordinates: coordinates.map(([x, y]): [number, number] => [x, y]) },
        adapter,
      ),
    ).toEqual([]);
  });

  it.each([
    [
      'target vertex',
      [
        [0, 0],
        [5, 0],
        [10, 0],
      ],
      [
        [5, -5],
        [5, 5],
      ],
    ],
    [
      'cutter vertex',
      [
        [0, 0],
        [10, 0],
      ],
      [
        [5, -5],
        [5, 0],
        [5, 5],
      ],
    ],
    [
      'small-scale crossing',
      [
        [0, 0],
        [1e-8, 0],
      ],
      [
        [5e-9, -5e-9],
        [5e-9, 5e-9],
      ],
    ],
  ] as const)('splits a proper %s crossing', async (_name, target, coordinates) => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([target]);

    const result = splitSelectedPolylines(
      dataset,
      0,
      new Set([0]),
      { type: 'polyline', coordinates: coordinates.map(([x, y]): [number, number] => [x, y]) },
      adapter,
    );

    expect(result[0]!.pieces).toHaveLength(2);
  });
  it.each([
    [
      'internal cutter touch',
      [
        [5, 1],
        [5, 0],
        [6, 1],
      ],
    ],
    [
      'internal target touch',
      [
        [4, 1],
        [5, 0],
        [6, 1],
      ],
    ],
  ] as const)('ignores an %s without splitting', async (_name, coordinates) => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [10, 0],
      ],
    ]);

    expect(
      splitSelectedPolylines(
        dataset,
        0,
        new Set([0]),
        { type: 'polyline', coordinates: coordinates.map(([x, y]): [number, number] => [x, y]) },
        adapter,
      ),
    ).toEqual([]);
  });

  it('partitions a mixed cutter only at its proper crossing', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [10, 0],
      ],
    ]);

    const result = splitSelectedPolylines(
      dataset,
      0,
      new Set([0]),
      {
        type: 'polyline',
        coordinates: [
          [2, -1],
          [2, 1],
          [8, 1],
          [8, 0],
          [9, 1],
        ],
      },
      adapter,
    );

    expect(result[0]!.pieces).toHaveLength(2);
  });

  it('preserves reversed path orientation when splitting a point', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [10, 0],
      ],
    ]);
    const shape = dataset.layers[0]!.shapes![0] as PathShape;
    shape[0]![0] = ~shape[0]![0]!;

    const result = splitSelectedPolylines(
      dataset,
      0,
      new Set([0]),
      { type: 'point', coordinates: [5, 0] },
      adapter,
    );

    replaceFixtureShapeWithPieces(dataset.layers[0]!, result[0]!.pieces);
    expect(exportLineCoordinates(dataset)).toEqual([
      [
        [10, 0],
        [5, 0],
      ],
      [
        [5, 0],
        [0, 0],
      ],
    ]);
  });
  it('ignores a same-side target V touch against a straight cutter', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [4, 1],
        [5, 0],
        [6, 1],
      ],
    ]);

    expect(
      splitSelectedPolylines(
        dataset,
        0,
        new Set([0]),
        {
          type: 'polyline',
          coordinates: [
            [4, 0],
            [6, 0],
          ],
        },
        adapter,
      ),
    ).toEqual([]);
  });

  it('splits alternating V/V rays at an internal vertex crossing', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [4, 1],
        [5, 0],
        [6, -1],
      ],
    ]);

    expect(
      splitSelectedPolylines(
        dataset,
        0,
        new Set([0]),
        {
          type: 'polyline',
          coordinates: [
            [4, -1],
            [5, 0],
            [6, 1],
          ],
        },
        adapter,
      )[0]!.pieces,
    ).toHaveLength(2);
  });
  it('ignores a T-junction sharing a target ray with the cutter', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [5, 0],
        [10, 0],
      ],
    ]);

    expect(
      splitSelectedPolylines(
        dataset,
        0,
        new Set([0]),
        {
          type: 'polyline',
          coordinates: [
            [10, 0],
            [5, 0],
            [5, -5],
          ],
        },
        adapter,
      ),
    ).toEqual([]);
  });

  it('ignores a reversed T-junction sharing a target ray with the cutter', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [10, 0],
        [5, 0],
        [0, 0],
      ],
    ]);

    expect(
      splitSelectedPolylines(
        dataset,
        0,
        new Set([0]),
        {
          type: 'polyline',
          coordinates: [
            [5, -5],
            [5, 0],
            [10, 0],
          ],
        },
        adapter,
      ),
    ).toEqual([]);
  });

  it('splits four distinct alternating rays at an internal crossing', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [5, 0],
        [10, 0],
      ],
    ]);

    expect(
      splitSelectedPolylines(
        dataset,
        0,
        new Set([0]),
        {
          type: 'polyline',
          coordinates: [
            [5, -5],
            [5, 0],
            [5, 5],
          ],
        },
        adapter,
      )[0]!.pieces,
    ).toHaveLength(2);
  });

  it('splits shallow distinct alternating rays at an internal crossing', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [5, 0],
        [10, 0],
      ],
    ]);

    expect(
      splitSelectedPolylines(
        dataset,
        0,
        new Set([0]),
        {
          type: 'polyline',
          coordinates: [
            [4, -1e-14],
            [5, 0],
            [6, 1e-14],
          ],
        },
        adapter,
      )[0]!.pieces,
    ).toHaveLength(2);
  });

  it('ignores a scaled exact shared ray', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [5, 0],
        [10, 0],
      ],
    ]);

    expect(
      splitSelectedPolylines(
        dataset,
        0,
        new Set([0]),
        {
          type: 'polyline',
          coordinates: [
            [5, -50],
            [5, 0],
            [50, 0],
          ],
        },
        adapter,
      ),
    ).toEqual([]);
  });

  it('ignores a cyclic west shared ray', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [5, 0],
        [10, 0],
      ],
    ]);

    expect(
      splitSelectedPolylines(
        dataset,
        0,
        new Set([0]),
        {
          type: 'polyline',
          coordinates: [
            [0, -0],
            [5, 0],
            [5, -5],
          ],
        },
        adapter,
      ),
    ).toEqual([]);
  });
  it('treats a point cutter endpoint as a no-op only for that multipart part', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [5, 0],
      ],
      [
        [0, 0],
        [10, 0],
      ],
    ]);
    const layer = dataset.layers[0]!;
    layer.shapes![0] = [
      [...(layer.shapes![0] as PathShape)[0]!],
      [...(layer.shapes![1] as PathShape)[0]!],
    ];
    layer.shapes!.splice(1, 1);
    layer.data!.getRecords?.().splice(1, 1);

    const result = splitSelectedPolylines(
      dataset,
      0,
      new Set([0]),
      { type: 'point', coordinates: [5, 0] },
      adapter,
    );

    expect(result[0]!.pieces).toHaveLength(3);
  });

  it('rejects a preceding degenerate selected part before cutter noding can drift part indices', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [10, 0],
      ],
    ]);
    const arcs = dataset.arcs!;
    const emptyArc = arcs.size();
    adapter.appendEmptyArc(arcs);
    const layer = dataset.layers[0]!;
    layer.shapes![0] = [[emptyArc], [...(layer.shapes![0] as PathShape)[0]!]];
    const beforeArcCount = arcs.size();

    expect(() =>
      splitSelectedPolylines(
        dataset,
        0,
        new Set([0]),
        {
          type: 'polyline',
          coordinates: [
            [5, -5],
            [5, 5],
          ],
        },
        adapter,
      ),
    ).toThrow(
      new SplitGeometryValidationError('geometry', 'selected polyline geometry is invalid'),
    );
    expect(arcs.size()).toBe(beforeArcCount);
  });

  it('normalizes consecutive duplicate line-cutter coordinates before transverse classification', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [10, 0],
      ],
    ]);

    expect(
      splitSelectedPolylines(
        dataset,
        0,
        new Set([0]),
        {
          type: 'polyline',
          coordinates: [
            [5, -5],
            [5, 0],
            [5, 0],
            [5, 5],
          ],
        },
        adapter,
      )[0]!.pieces,
    ).toHaveLength(2);
  });

  it('rejects disconnected zero-length arcs in a preceding part before cutter noding', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [10, 0],
      ],
    ]);
    const arcs = dataset.arcs!;
    const firstZeroArc = arcs.size();
    adapter.appendEmptyArc(arcs);
    adapter.appendVertex(arcs, [0, 0]);
    adapter.appendVertex(arcs, [0, 0]);
    const secondZeroArc = arcs.size();
    adapter.appendEmptyArc(arcs);
    adapter.appendVertex(arcs, [1, 1]);
    adapter.appendVertex(arcs, [1, 1]);
    const layer = dataset.layers[0]!;
    layer.shapes![0] = [[firstZeroArc, secondZeroArc], [...(layer.shapes![0] as PathShape)[0]!]];
    const beforeArcCount = arcs.size();

    expect(() =>
      splitSelectedPolylines(
        dataset,
        0,
        new Set([0]),
        {
          type: 'polyline',
          coordinates: [
            [5, -5],
            [5, 5],
          ],
        },
        adapter,
      ),
    ).toThrow(
      new SplitGeometryValidationError('geometry', 'selected polyline geometry is invalid'),
    );
    expect(arcs.size()).toBe(beforeArcCount);
  });
  it('merges seam fragments of a closed ring cut by a polyline into N pieces', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
        [0, 0],
      ],
    ]);

    const result = splitSelectedPolylines(
      dataset,
      0,
      new Set([0]),
      {
        type: 'polyline',
        coordinates: [
          [-1, 5],
          [11, 5],
        ],
      },
      adapter,
    );

    expect(result).toHaveLength(1);
    expect(result[0]!.pieces).toHaveLength(2);
    replaceFixtureShapeWithPieces(dataset.layers[0]!, result[0]!.pieces);
    expect(exportLineCoordinates(dataset)).toEqual([
      [
        [0, 5],
        [0, 0],
        [10, 0],
        [10, 5],
      ],
      [
        [10, 5],
        [10, 10],
        [0, 10],
        [0, 5],
      ],
    ]);
  });

  it('does not split a closed ring cut at a single point', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const dataset = await importLines([
      [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
        [0, 0],
      ],
    ]);

    const result = splitSelectedPolylines(
      dataset,
      0,
      new Set([0]),
      { type: 'point', coordinates: [10, 5] },
      adapter,
    );

    expect(result).toHaveLength(0);
  });
});
