import { isPathLayer } from '../../../shared/types/mapshaper-types';
import { TopologySource } from '../topology-source';
import { asMutableTopologySource } from '../../../domain/source/source';
import { describe, expect, it, vi } from 'vitest';
import { getDefaultMapshaperAdapter } from '../../../integrations/mapshaper/adapter';
import type { EditCommand } from '../../../domain/edit/edit-command';
import type { EmapHostInternal } from '../emap-host';
import { EventDispatcher } from '../../core/events';
import { SelectionServiceImpl } from '../../providers/workspace/selection';
import { HighlightManager } from '../highlight-manager';
import { LayerRegistry } from '../layer-registry';
import { MapshaperOps } from '../mapshaper-ops';
import type { MapshaperDataset, MapshaperLayer } from '../../../shared/types/mapshaper-types';
import type { FeatureRef } from '../types';
import type { OpContext } from './_context';
import { Err, okValue } from '../../../shared/op-result';
import { Selection } from '../selection';
import { addPart, deletePart } from './parts';
import { _runPreparedEditCommandMany } from './_runner';
import { shapeSegments, shoelaceArea, validatePolygon } from './geometry-2d';

const adapter = getDefaultMapshaperAdapter();
type Position = [number, number];
type PathGeometry =
  | GeoJSON.Polygon
  | GeoJSON.MultiPolygon
  | GeoJSON.LineString
  | GeoJSON.MultiLineString;

async function importDataset(...geometries: PathGeometry[]): Promise<MapshaperDataset> {
  return adapter.runImport('-i "parts.geojson"', {
    'parts.geojson': JSON.stringify({
      type: 'FeatureCollection',
      features: geometries.map((geometry) => ({
        type: 'Feature',
        properties: { name: 'selected' },
        geometry,
      })),
    }),
  });
}

function exported(dataset: MapshaperDataset): PathGeometry {
  const file = adapter.exportFileContent(dataset, { format: 'geojson' })[0]!;
  const collection = JSON.parse(String(file.content)) as GeoJSON.FeatureCollection;
  return collection.features[0]!.geometry as PathGeometry;
}

async function createFixture(
  geometry: PathGeometry,
  refs: FeatureRef[] = [{ source: 'source', layer: 'parts', id: 0 }],
) {
  const dataset = await importDataset(geometry);
  const entries: EditCommand[] = [];
  const source = asMutableTopologySource(new TopologySource('source'));
  source.setDataset(dataset, false);
  const sources = new Map([['source', source]]);
  const selection = new Selection();
  selection.apply(refs, 'replace');
  const host = {
    _selection: selection,
    _sources: sources,
    _history: {
      push: (command: EditCommand) => entries.push(command),
      isCapturing: () => false,
    },
    _fireHistoryChange: vi.fn(),
    _fireSelectionChange: vi.fn(),
    fire: vi.fn(),
    layers: new LayerRegistry(sources),
  } as unknown as EmapHostInternal;
  const ctx: OpContext = {
    host,
    runDatasetCommandParsed: async () => okValue(undefined),
    runPreparedDatasetCommandParsed: async () => okValue(undefined),
    runPreparedEditCommand: async (_sourceId, _label, plan) => {
      const outcome = plan(dataset, source);
      if ('ok' in outcome) return outcome;
      outcome.command.do();
      entries.push(outcome.command);
      return okValue(outcome.value);
    },
    runPreparedDatasetMutation: async () => {
      throw new Error('Dataset mutation is not used by this direct-edit fixture');
    },
    runPreparedEditCommandMany: (sourceIds, label, plan, search) =>
      _runPreparedEditCommandMany(host, sourceIds, label, plan, search),
  };
  return { ctx, dataset: () => dataset, entries };
}

function integrationHarness(
  dataset: MapshaperDataset,
  selectionRefs: FeatureRef[] = [{ source: 'source', layer: 'parts', id: 0 }],
) {
  const source = asMutableTopologySource(new TopologySource('source'));
  source.setDataset(dataset, false);
  const sources = new Map([['source', source]]);
  const selection = new Selection();
  selection.apply(selectionRefs, 'replace');
  const highlights = new HighlightManager();
  const selectionService = new SelectionServiceImpl({
    document: {
      _selection: selection,
      _highlightManager: highlights,
      layers: new LayerRegistry(sources),
    },
    events: new EventDispatcher(),
    signals: { requestRender: vi.fn(), requestOverlay: vi.fn() },
  });
  const history = {
    entries: [] as Array<{ undo(): void }>,
    push(entry: { undo(): void }) {
      this.entries.push(entry);
    },
    isCapturing: () => false,
  };
  const host = {
    _activeTransaction: null,
    _removed: false,
    _sources: sources,
    _history: history,
    _selection: selection,
    layers: new LayerRegistry(sources),
    _clearHighlightsForLayer: (sourceId: string, layerKeys: readonly string[]) =>
      selectionService._clearHighlightsForLayer(sourceId, layerKeys),
    _invalidateShapeCachesForSources: vi.fn(),
    _scheduleRender: vi.fn(),
    _fireHistoryChange: vi.fn(),
    _fireSelectionChange: vi.fn(),
    fire: vi.fn(),
  } as unknown as EmapHostInternal;
  return { ops: new MapshaperOps(host), source, selection, history, highlights };
}

const square: Position[] = [
  [0, 0],
  [10, 0],
  [10, 10],
  [0, 10],
  [0, 0],
];

describe('addPart', () => {
  it.each([0, 1, 3])('rejects a sparse part with a missing coordinate at %i', async (index) => {
    const fixture = await createFixture({ type: 'Polygon', coordinates: [square] });
    const dataset = fixture.dataset();
    const before = exported(dataset);
    const arcCount = dataset.arcs!.size();
    const selection = fixture.ctx.host._selection.getAll();
    const coordinates = square.slice(0, 4).map(([x, y]): Position => [x + 20, y]);
    Reflect.deleteProperty(coordinates, index);

    await expect(addPart(fixture.ctx, { coordinates })).resolves.toMatchObject({
      ok: false,
      error: { kind: 'validation', field: 'part' },
    });
    expect(exported(dataset)).toEqual(before);
    expect(dataset.arcs!.size()).toBe(arcCount);
    expect(fixture.ctx.host._selection.getAll()).toEqual(selection);
    expect(fixture.entries).toHaveLength(0);
  });

  it.each<MapshaperLayer>([
    { name: 'parts', geometry_type: 'point', shapes: [[[2, 2]]] },
    { name: 'parts', geometry_type: 'polyline', shapes: null },
  ])('rejects a selected $geometry_type layer without path shapes', async (layer) => {
    const fixture = integrationHarness({ layers: [layer] });
    await expect(
      fixture.ops.addPart({
        coordinates: [
          [20, 0],
          [30, 0],
        ],
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'validation',
        field: 'layer',
        reason: 'selected layer must have polyline or polygon geometry',
      },
    });
    expect(fixture.history.entries).toHaveLength(0);
  });

  it('adds an independent polygon exterior with the existing exterior orientation', async () => {
    const fixture = await createFixture({ type: 'Polygon', coordinates: [square] });
    await expect(
      addPart(fixture.ctx, {
        coordinates: [
          [20, 0],
          [30, 0],
          [30, 10],
          [20, 10],
        ],
      }),
    ).resolves.toEqual({ ok: true, value: undefined });
    const layer = fixture.dataset().layers[0]!;
    if (!isPathLayer(layer) || !layer.shapes?.[0]) throw new Error('Expected path fixture shape');
    const shape = layer.shapes[0];
    expect(shape).toHaveLength(2);
    const first = shoelaceArea(
      shapeSegments([shape[0]!], fixture.dataset().arcs!).map(([start]) => start),
    );
    const second = shoelaceArea(
      shapeSegments([shape[1]!], fixture.dataset().arcs!).map(([start]) => start),
    );
    expect(Math.sign(first)).toBe(Math.sign(second));
    expect(() => validatePolygon(shape, fixture.dataset().arcs!, adapter)).not.toThrow();
    expect(exported(fixture.dataset()).type).toBe('MultiPolygon');
  });

  it('rejects reversed polygon part winding without changing geometry or history', async () => {
    const dataset = await importDataset({ type: 'Polygon', coordinates: [square] });
    const before = exported(dataset);
    const beforeArcCount = dataset.arcs!.size();
    const fixture = integrationHarness(dataset);

    const result = await fixture.ops.addPart({
      coordinates: [
        [20, 0],
        [20, 10],
        [30, 10],
        [30, 0],
      ],
    });

    expect(result).toMatchObject({ ok: false, error: { kind: 'validation', field: 'part' } });
    expect(fixture.source.getDataset()).toBe(dataset);
    expect(exported(dataset)).toEqual(before);
    expect(dataset.arcs!.size()).toBe(beforeArcCount);
    expect(fixture.history.entries).toHaveLength(0);
  });

  it('rejects a stale prepared dataset without mutating or recording history', async () => {
    const fixture = await createFixture({ type: 'Polygon', coordinates: [square] });
    const before = exported(fixture.dataset());
    let historyEntries = 0;
    fixture.ctx.runPreparedEditCommand = async (_sourceId, _label, plan) => {
      const dataset = fixture.dataset();
      const source = fixture.ctx.host._sources.get('source');
      if (!source) throw new Error('Missing fixture source');
      const result = plan({ ...dataset }, source);
      if (!('ok' in result)) throw new Error('Stale preparation unexpectedly succeeded');
      if (result.ok) historyEntries++;
      return result;
    };

    await expect(
      addPart(fixture.ctx, {
        coordinates: [
          [20, 0],
          [30, 0],
          [30, 10],
          [20, 10],
        ],
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'stale-operation' },
    });
    expect(exported(fixture.dataset())).toEqual(before);
    expect(historyEntries).toBe(0);
  });

  it('allows an island inside an existing hole', async () => {
    const fixture = await createFixture({
      type: 'Polygon',
      coordinates: [
        square,
        [
          [2, 2],
          [2, 8],
          [8, 8],
          [8, 2],
          [2, 2],
        ],
      ],
    });
    await expect(
      addPart(fixture.ctx, {
        coordinates: [
          [3, 3],
          [5, 3],
          [5, 5],
          [3, 5],
        ],
      }),
    ).resolves.toMatchObject({ ok: true });
    const layer = fixture.dataset().layers[0]!;
    if (!isPathLayer(layer) || !layer.shapes?.[0]) throw new Error('Expected path fixture shape');
    const shape = layer.shapes[0];
    expect(shape).toHaveLength(3);
  });

  it.each([
    [
      'overlap',
      [
        [8, 2],
        [12, 2],
        [12, 6],
        [8, 6],
      ],
    ],
    [
      'crosses a boundary',
      [
        [-1, 4],
        [5, 4],
        [5, 6],
        [-1, 6],
      ],
    ],
    [
      'encloses an existing exterior',
      [
        [-1, -1],
        [11, -1],
        [11, 11],
        [-1, 11],
      ],
    ],
  ])('rejects a polygon part that %s', async (_name, coordinates) => {
    const fixture = await createFixture({ type: 'Polygon', coordinates: [square] });
    await expect(
      addPart(fixture.ctx, { coordinates: coordinates.map(([x, y]): [number, number] => [x, y]) }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'validation', field: 'part' },
    });
  });

  it('adds an independent line part', async () => {
    const fixture = await createFixture({
      type: 'LineString',
      coordinates: [
        [0, 0],
        [10, 0],
      ],
    });
    await expect(
      addPart(fixture.ctx, {
        coordinates: [
          [0, 2],
          [10, 2],
        ],
      }),
    ).resolves.toEqual({ ok: true, value: undefined });
    expect(exported(fixture.dataset())).toEqual({
      type: 'MultiLineString',
      coordinates: [
        [
          [0, 0],
          [10, 0],
        ],
        [
          [0, 2],
          [10, 2],
        ],
      ],
    });
  });

  it.each([
    ['has fewer than two vertices', [[1, 1]]],
    [
      'self-intersects',
      [
        [0, 2],
        [4, 6],
        [0, 6],
        [4, 2],
      ],
    ],
    [
      'conflicts with an existing line',
      [
        [0, 0],
        [10, 0],
      ],
    ],
  ])('rejects a line part that %s', async (_name, coordinates) => {
    const fixture = await createFixture({
      type: 'LineString',
      coordinates: [
        [0, 0],
        [10, 0],
      ],
    });
    await expect(
      addPart(fixture.ctx, { coordinates: coordinates.map(([x, y]): [number, number] => [x, y]) }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'validation', field: 'part' },
    });
  });

  it('rejects a zero-area polygon part', async () => {
    const fixture = await createFixture({ type: 'Polygon', coordinates: [square] });
    await expect(
      addPart(fixture.ctx, {
        coordinates: [
          [20, 0],
          [25, 0],
          [30, 0],
        ],
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'validation', field: 'part' },
    });
  });
});

describe('addPart direct edit', () => {
  const NEW_PART: [number, number][] = [
    [20, 0],
    [30, 0],
    [30, 10],
    [20, 10],
  ];

  it('commits in place; undo/redo stable across rounds; arc count stable', async () => {
    const fixture = await createFixture({ type: 'Polygon', coordinates: [square] });
    const arcs = fixture.dataset().arcs!;
    const originalArcCount = arcs.size();
    const partCount = () => fixture.dataset().layers[0]!.shapes![0]!.length;
    const copySpy = vi.spyOn(adapter, 'copyDataset');
    try {
      const result = await addPart(fixture.ctx, { coordinates: NEW_PART });
      expect(result.ok).toBe(true);
      expect(copySpy).not.toHaveBeenCalled();
    } finally {
      copySpy.mockRestore();
    }
    expect(partCount()).toBe(2);
    expect(arcs.size()).toBe(originalArcCount + 1);
    expect(fixture.entries).toHaveLength(1);

    fixture.entries[0]!.undo();
    expect(partCount()).toBe(1);
    expect(arcs.size()).toBe(originalArcCount);
    fixture.entries[0]!.do();
    fixture.entries[0]!.undo();
    fixture.entries[0]!.do();
    expect(partCount()).toBe(2);
    expect(arcs.size()).toBe(originalArcCount + 1);
  });
});

describe('deletePart', () => {
  it('removes a polygon exterior together with its holes and restores them on undo', async () => {
    const hole: Position[] = [
      [2, 2],
      [2, 8],
      [8, 8],
      [8, 2],
      [2, 2],
    ];
    const fixture = await createFixture({ type: 'Polygon', coordinates: [square, hole] });
    const before = exported(fixture.dataset());
    const layer = fixture.dataset().layers[0]!;
    if (!isPathLayer(layer) || !layer.shapes) throw new Error('Expected path fixture shapes');
    const arcCount = fixture.dataset().arcs!.size();

    await expect(deletePart(fixture.ctx, { point: [1, 1] })).resolves.toMatchObject({ ok: true });
    expect(layer.shapes).toHaveLength(0);
    expect(layer.data!.getRecords?.()).toHaveLength(0);
    expect(fixture.ctx.host._selection.getAll()).toEqual([]);
    expect(fixture.dataset().arcs!.size()).toBe(arcCount);

    fixture.entries[0]!.undo();
    expect(exported(fixture.dataset())).toEqual(before);
    expect(layer.data!.getRecords?.()).toHaveLength(1);
    expect(fixture.ctx.host._selection.getAll()).toEqual([
      { source: 'source', layer: 'parts', id: 0 },
    ]);
    fixture.entries[0]!.do();
    expect(layer.shapes).toHaveLength(0);
  });

  it('removes only the hit exterior and its holes from a multipart polygon', async () => {
    const hole: Position[] = [
      [2, 2],
      [2, 8],
      [8, 8],
      [8, 2],
      [2, 2],
    ];
    const other = square.map(([x, y]): Position => [x + 20, y]);
    const otherHole = hole.map(([x, y]): Position => [x + 20, y]);
    const fixture = await createFixture({
      type: 'MultiPolygon',
      coordinates: [
        [square, hole],
        [other, otherHole],
      ],
    });
    const before = exported(fixture.dataset());
    const layer = fixture.dataset().layers[0]!;
    if (!isPathLayer(layer) || !layer.shapes?.[0]) throw new Error('Expected path fixture shape');
    const shape = layer.shapes[0];
    const expected = shape.slice(2);

    await expect(deletePart(fixture.ctx, { point: [1, 1] })).resolves.toMatchObject({ ok: true });
    expect(fixture.dataset().layers[0]!.shapes![0]).toEqual(expected);
    expect((exported(fixture.dataset()) as GeoJSON.Polygon).coordinates).toHaveLength(2);
    fixture.entries[0]!.undo();
    expect(exported(fixture.dataset())).toEqual(before);
    fixture.entries[0]!.do();
    expect(fixture.dataset().layers[0]!.shapes![0]).toEqual(expected);
  });

  it('deletes a polygon island and a hole by hit point', async () => {
    const geometry: GeoJSON.MultiPolygon = {
      type: 'MultiPolygon',
      coordinates: [
        [
          square,
          [
            [2, 2],
            [2, 8],
            [8, 8],
            [8, 2],
            [2, 2],
          ],
        ],
        [
          [
            [20, 0],
            [30, 0],
            [30, 10],
            [20, 10],
            [20, 0],
          ],
        ],
      ],
    };
    const islandFixture = await createFixture(geometry);
    await expect(deletePart(islandFixture.ctx, { point: [25, 5] })).resolves.toMatchObject({
      ok: true,
    });
    expect((exported(islandFixture.dataset()) as GeoJSON.Polygon).coordinates).toHaveLength(2);
    const holeFixture = await createFixture(geometry);
    await expect(deletePart(holeFixture.ctx, { point: [3, 3] })).resolves.toMatchObject({
      ok: true,
    });
    expect((exported(holeFixture.dataset()) as GeoJSON.MultiPolygon).coordinates[0]).toHaveLength(
      1,
    );
  });

  it('deletes an island before the enclosing hole when their hit areas overlap', async () => {
    const fixture = await createFixture({
      type: 'Polygon',
      coordinates: [
        square,
        [
          [2, 2],
          [2, 8],
          [8, 8],
          [8, 2],
          [2, 2],
        ],
      ],
    });
    await expect(
      addPart(fixture.ctx, {
        coordinates: [
          [3, 3],
          [5, 3],
          [5, 5],
          [3, 5],
        ],
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(deletePart(fixture.ctx, { point: [4, 4] })).resolves.toMatchObject({ ok: true });
    const layer = fixture.dataset().layers[0]!;
    if (!isPathLayer(layer) || !layer.shapes?.[0]) throw new Error('Expected path fixture shape');
    const shape = layer.shapes[0];
    expect(shape).toHaveLength(2);
    const exteriorArea = shoelaceArea(
      shapeSegments([shape[0]!], fixture.dataset().arcs!).map(([start]) => start),
    );
    const remainingArea = shoelaceArea(
      shapeSegments([shape[1]!], fixture.dataset().arcs!).map(([start]) => start),
    );
    expect(Math.sign(remainingArea)).toBe(-Math.sign(exteriorArea));
  });

  it('deletes the closest line part within tolerance', async () => {
    const fixture = await createFixture({
      type: 'MultiLineString',
      coordinates: [
        [
          [0, 0],
          [10, 0],
        ],
        [
          [0, 5],
          [10, 5],
        ],
      ],
    });
    await expect(
      deletePart(fixture.ctx, { point: [4, 5.2], tolerance: 0.25 }),
    ).resolves.toMatchObject({ ok: true });
    expect(exported(fixture.dataset())).toEqual({
      type: 'LineString',
      coordinates: [
        [0, 0],
        [10, 0],
      ],
    });
  });

  it('deletes the whole feature when its last part is removed, without any selection', async () => {
    const single = await createFixture({ type: 'Polygon', coordinates: [square] }, []);
    await expect(deletePart(single.ctx, { point: [5, 5] })).resolves.toMatchObject({ ok: true });
    expect(single.dataset().layers[0]!.shapes).toHaveLength(0);
    expect(single.dataset().layers[0]!.data?.getRecords?.()).toHaveLength(0);
  });

  it('drops the removed feature from the selection through the real runner', async () => {
    const dataset = await importDataset({ type: 'Polygon', coordinates: [square] });
    dataset.layers[0]!.name = 'parts';
    const fixture = integrationHarness(dataset);
    await expect(fixture.ops.deletePart({ point: [5, 5] })).resolves.toEqual({
      ok: true,
      value: undefined,
    });
    expect(fixture.source.getLayers()[0]?.shapes).toHaveLength(0);
    expect(fixture.selection.getAll()).toEqual([]);
  });

  it.each([
    { name: 'parts', label: 'named' },
    { name: undefined, label: 'unnamed' },
  ])('removes the selection and highlights for a $label native layer', async (entry) => {
    const dataset = await importDataset({ type: 'Polygon', coordinates: [square] });
    const layer = dataset.layers[0]!;
    layer.name = entry.name;
    const fixture = integrationHarness(dataset, []);
    const refs = [{ source: 'source', layer: layer.id!, id: 0 }];
    fixture.selection.apply(refs, 'replace');
    fixture.highlights.setHighlightedFeatures(refs);

    await expect(fixture.ops.deletePart({ point: [5, 5] })).resolves.toMatchObject({ ok: true });
    expect(fixture.selection.getAll()).toEqual([]);
    expect(fixture.highlights.getByLayer('source', layer.id!)).toEqual([]);
  });

  it('preserves a canonical peer when the edited layer has a colliding alias', async () => {
    const dataset = await importDataset(
      ...[0, 20, 40, 60].map(
        (offset): GeoJSON.Polygon => ({
          type: 'Polygon',
          coordinates: [square.map(([x, y]) => [x + offset, y])],
        }),
      ),
    );
    const shapes = dataset.layers[0]?.shapes;
    if (!shapes) throw new Error('Expected path fixture shapes');
    const edited: MapshaperLayer = {
      name: 'A',
      id: 'B',
      geometry_type: 'polygon',
      shapes: shapes.slice(0, 2),
    };
    const peer: MapshaperLayer = { name: 'B', geometry_type: 'polygon', shapes: shapes.slice(2) };
    dataset.layers = [edited, peer];
    const otherRefs = [
      { source: 'source', layer: 'B', id: 0 },
      { source: 'source', layer: 'B', id: 1 },
      { source: 'other', layer: 'A', id: 1 },
    ];
    const before = [
      { source: 'source', layer: 'A', id: 0 },
      { source: 'source', layer: 'A', id: 1 },
      ...otherRefs,
    ];
    const fixture = integrationHarness(dataset, before);
    fixture.highlights.setHighlightedFeatures(before);

    await expect(fixture.ops.deletePart({ point: [5, 5] })).resolves.toMatchObject({ ok: true });
    expect(edited.shapes).toEqual(shapes.slice(1, 2));
    expect(peer.shapes).toEqual(shapes.slice(2));
    expect
      .soft(fixture.selection.getAll())
      .toEqual([{ source: 'source', layer: 'A', id: 0 }, ...otherRefs]);
    expect(fixture.highlights.getByLayer('source', 'A')).toEqual([]);
    expect.soft(fixture.highlights.getByLayer('source', 'B')).toEqual([0, 1]);
    expect(fixture.highlights.getByLayer('other', 'A')).toEqual([1]);

    expect(fixture.history.entries).toHaveLength(1);
    fixture.history.entries[0]!.undo();
    expect(edited.shapes).toEqual(shapes.slice(0, 2));
    expect(peer.shapes).toEqual(shapes.slice(2));
    expect(fixture.selection.getAll()).toEqual(before);
  });

  it('propagates non-validation runner failures instead of reporting a miss', async () => {
    const fixture = await createFixture({ type: 'Polygon', coordinates: [square] });
    fixture.ctx.runPreparedEditCommandMany = async () => Err.hostRemoved();
    await expect(deletePart(fixture.ctx, { point: [5, 5] })).resolves.toMatchObject({
      ok: false,
      error: { kind: 'host-removed' },
    });
  });

  it('reports an invalid matched exterior and prefers a later valid source', async () => {
    const geometry: GeoJSON.Polygon = { type: 'Polygon', coordinates: [square] };
    const fixture = await createFixture(geometry);
    const layer = fixture.dataset().layers[0]!;
    if (!isPathLayer(layer) || !layer.shapes?.[0]) throw new Error('Expected path fixture shape');
    layer.shapes[0][0] = layer.shapes[0]
      [0]!.slice()
      .reverse()
      .map((arcId) => ~arcId);
    const before = structuredClone(layer.shapes);
    const beforeRecords = structuredClone(layer.data?.getRecords?.());
    const beforeSelection = fixture.ctx.host._selection.getAll();
    const arcCount = fixture.dataset().arcs!.size();

    await expect(deletePart(fixture.ctx, { point: [5, 5] })).resolves.toEqual({
      ok: false,
      error: {
        kind: 'validation',
        field: 'geometry',
        reason: 'selected polygon geometry is invalid',
      },
    });
    await expect(deletePart(fixture.ctx, { point: [15, 15] })).resolves.toEqual({
      ok: false,
      error: { kind: 'validation', field: 'part', reason: 'no part contains the point' },
    });
    expect(layer.shapes).toEqual(before);
    expect(layer.data?.getRecords?.()).toEqual(beforeRecords);
    expect(fixture.dataset().arcs!.size()).toBe(arcCount);
    expect(fixture.ctx.host._selection.getAll()).toEqual(beforeSelection);
    expect(fixture.entries).toHaveLength(0);

    const validDataset = await importDataset(geometry);
    const nextSource = asMutableTopologySource(new TopologySource('valid'));
    nextSource.setDataset(validDataset, false);
    fixture.ctx.host._sources.set('valid', nextSource);
    await expect(deletePart(fixture.ctx, { point: [5, 5] })).resolves.toEqual(okValue(undefined));
    expect(layer.shapes).toEqual(before);
    expect(validDataset.layers[0]!.shapes).toHaveLength(0);
    expect(fixture.ctx.host._selection.getAll()).toEqual(beforeSelection);
    expect(fixture.entries).toHaveLength(1);
  });

  it('rejects a line point outside tolerance', async () => {
    const line = await createFixture({
      type: 'MultiLineString',
      coordinates: [
        [
          [0, 0],
          [10, 0],
        ],
        [
          [0, 5],
          [10, 5],
        ],
      ],
    });
    await expect(deletePart(line.ctx, { point: [4, 3], tolerance: 0.25 })).resolves.toMatchObject({
      ok: false,
      error: { kind: 'validation', field: 'part', reason: 'no part near the point' },
    });
  });

  it('records one undoable history entry and restores selection', async () => {
    const dataset = await importDataset({ type: 'Polygon', coordinates: [square] });
    dataset.layers[0]!.name = 'parts';
    const before = exported(dataset);
    const fixture = integrationHarness(dataset);
    await expect(
      fixture.ops.addPart({
        coordinates: [
          [20, 0],
          [30, 0],
          [30, 10],
          [20, 10],
        ],
      }),
    ).resolves.toEqual({ ok: true, value: undefined });
    expect(fixture.history.entries).toHaveLength(1);
    expect(fixture.selection.getAll()).toEqual([{ source: 'source', layer: 'parts', id: 0 }]);
    fixture.history.entries[0]!.undo();
    expect(fixture.source.getDataset()).toBe(dataset);
    expect(exported(dataset)).toEqual(before);
    expect(fixture.selection.getAll()).toEqual([{ source: 'source', layer: 'parts', id: 0 }]);
  });
});

describe('deletePart direct edit', () => {
  const MULTI_PART: GeoJSON.MultiPolygon = {
    type: 'MultiPolygon',
    coordinates: [
      [
        [
          [0, 0],
          [10, 0],
          [10, 10],
          [0, 10],
          [0, 0],
        ],
      ],
      [
        [
          [20, 0],
          [30, 0],
          [30, 10],
          [20, 10],
          [20, 0],
        ],
      ],
    ],
  };

  it('deleting one of several parts patches the shape without arc compaction', async () => {
    const fixture = await createFixture(MULTI_PART);
    const arcs = fixture.dataset().arcs!;
    const arcCount = arcs.size();
    const partCount = () => fixture.dataset().layers[0]!.shapes![0]!.length;
    const cleanSpy = vi.spyOn(adapter, 'cleanArcReferences');
    try {
      const result = await deletePart(fixture.ctx, { point: [25, 5] });
      expect(result.ok).toBe(true);
      expect(cleanSpy).not.toHaveBeenCalled();
      expect(arcs.size()).toBe(arcCount);
      expect(partCount()).toBe(1);
    } finally {
      cleanSpy.mockRestore();
    }
    fixture.entries[0]!.undo();
    expect(partCount()).toBe(2);
    expect(arcs.size()).toBe(arcCount);
  });

  it('deleting the last part removes feature row, record, selection — all restored by undo', async () => {
    const fixture = await createFixture({ type: 'Polygon', coordinates: [square] });
    const highlight = vi.fn();
    fixture.ctx.host._clearHighlightsForLayer = highlight;
    const layer = fixture.dataset().layers[0]!;
    if (!isPathLayer(layer) || !layer.shapes) throw new Error('Expected path fixture shapes');
    const result = await deletePart(fixture.ctx, { point: [5, 5] });
    expect(result.ok).toBe(true);
    expect(layer.shapes).toHaveLength(0);
    expect(layer.data!.getRecords?.()).toHaveLength(0);
    expect(fixture.ctx.host._selection.getAll()).toEqual([]);
    expect(highlight).toHaveBeenCalledWith('source', expect.arrayContaining(['parts']));

    fixture.entries[0]!.undo();
    expect(layer.shapes).toHaveLength(1);
    expect(layer.data!.getRecords?.()).toHaveLength(1);
    expect(fixture.ctx.host._selection.getAll()).toEqual([
      { source: 'source', layer: 'parts', id: 0 },
    ]);
  });
});
