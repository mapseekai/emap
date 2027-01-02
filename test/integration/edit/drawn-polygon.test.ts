// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { createPolygonDrawing } from '../../utils/drawn-polygon';
import { getDefaultMapshaperAdapter } from '../../../src/integrations/mapshaper/adapter';
import { toArrowTable } from '../../../src/integrations/arrow/dataset-to-table';
import { fromArrowTable } from '../../../src/integrations/arrow/table-to-dataset';
import type { PathShape } from '../../../src/shared/types/mapshaper-types';

import { datasetFromGeoJSON } from '../../utils/arrow';
const adapter = getDefaultMapshaperAdapter();
const square: [number, number][] = [
  [-5, -5],
  [5, -5],
  [5, 5],
  [-5, 5],
];

describe('drawn polygon winding (#35)', () => {
  for (const reverse of [false, true])
    for (const finish of ['click', 'Enter', 'dblclick'] as const) {
      it(`normalizes ${reverse ? 'CW' : 'CCW'} input on ${finish} through native history and ring edits`, async () => {
        const { map, target, draw, dataset } = await createPolygonDrawing();
        const errors = vi.fn();
        map.on('error', errors);
        await draw(reverse ? square.toReversed() : square, finish);
        const assertPolygon = async () => {
          const mask = await dataset();
          const layer = mask.layers[0];
          expect(layer.shapes).toHaveLength(1);
          expect(layer.data?.getRecords?.()).toEqual([{ label: 'drawn' }]);
          const paths = adapter.exportPathData(
            layer.shapes![0] as PathShape,
            mask.arcs!,
            'polygon',
          ).pathData;
          expect(paths.map((path) => path.area)).toEqual([100]);
          for (const encoding of ['native', 'wkb'] as const)
            expect(toArrowTable(mask, { encoding }).getChild('geometry')!.isValid(0)).toBe(true);
        };
        await assertPolygon();
        const ids = map.features.ids(target).items;
        for (let cycle = 0; cycle < 3; cycle++) {
          expect(await map.undoAsync()).toBe(true);
          expect(map.features.ids(target).items).toEqual([]);
          expect(map.history.canUndo()).toBe(false);
          expect(await map.redoAsync()).toBe(true);
          expect(map.features.ids(target).items).toEqual(ids);
          await assertPolygon();
        }
        const ring: [number, number][] = [
          [-2, -2],
          [2, -2],
          [2, 2],
          [-2, 2],
        ];
        await map.editing.advanced({
          type: 'addRing',
          target,
          ring: reverse ? ring.toReversed() : ring,
        });
        expect((await dataset()).layers[0].shapes![0]).toHaveLength(2);
        expect(
          (await map.editing.advanced({ type: 'fillRing', target, point: [0, 0] })).changed,
        ).toBe(true);
        expect((await dataset()).layers[0].shapes).toHaveLength(2);
        expect(await map.undoAsync()).toBe(true);
        expect(
          (await map.editing.advanced({ type: 'deleteRing', target, point: [0, 0] })).changed,
        ).toBe(true);
        await assertPolygon();
        expect(errors).not.toHaveBeenCalled();
      });
    }
  it.each<{ points: [number, number][] }>([
    {
      points: [
        [0, 0],
        [1, 0],
        [2, 0],
      ],
    },
    {
      points: [
        [0, 0],
        [4, 4],
        [0, 4],
        [3, 0],
      ],
    },
  ])('rejects an ambiguous draft before history or publication: $points', async ({ points }) => {
    const { map, target, draw } = await createPolygonDrawing();
    const initial = map.features.snapshot(target);
    const rejected = vi.fn();
    map.on('error', rejected);
    await expect(draw(points)).rejects.toBeInstanceOf(Error);
    expect(rejected).toHaveBeenCalledOnce();
    expect(map.features.ids(target).items).toHaveLength(0);
    expect(map.features.snapshot(target)).toEqual(initial);
    expect(map.history.canUndo()).toBe(false);
    map.tools.cancel();
    await draw(square);
    expect(map.features.ids(target).items).toHaveLength(1);
    expect(await map.undoAsync()).toBe(true);
    expect(map.history.canUndo()).toBe(false);
  });

  it('repairs a private codec copy, preserves shared arcs and publishes the corrected feature in one reversible edit', async () => {
    const ring = (left: number, bottom: number, right: number, top: number) => [
      [left, bottom],
      [right, bottom],
      [right, top],
      [left, top],
      [left, bottom],
    ];
    const input = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { id: 1 },
          geometry: {
            type: 'MultiPolygon',
            coordinates: [
              [ring(0, 0, 10, 10), ring(2, 2, 8, 8)],
              [ring(4, 4, 6, 6)],
              [ring(20, 0, 30, 10), ring(22, 2, 28, 8)],
            ],
          },
        },
        {
          type: 'Feature',
          properties: { id: 2 },
          geometry: { type: 'Polygon', coordinates: [ring(10, 0, 12, 10)] },
        },
        { type: 'Feature', properties: { id: 3 }, geometry: null },
      ],
    };
    const dataset = await datasetFromGeoJSON(input);
    const layer = dataset.layers[0]!;
    layer.name = 'draft';
    const ringRefs = (shape: unknown) => (shape as PathShape).map((part) => part.join(',')).sort();
    const normalizedShape = ringRefs(layer.shapes![0]);
    layer.shapes![0] = (layer.shapes![0] as PathShape).map((part) =>
      part
        .slice()
        .reverse()
        .map((id) => ~id),
    );
    const brokenShape = structuredClone(layer.shapes![0]);
    const neighbor = structuredClone(layer.shapes![1]);
    dataset.layers.push({
      name: 'other',
      geometry_type: 'polygon',
      shapes: [structuredClone(neighbor)],
      data: adapter.createDataTable([{ label: 'untouched' }]),
    });
    const vertices = dataset.arcs!.getVertexData!();
    const xx = Array.from(vertices.xx),
      yy = Array.from(vertices.yy);
    const nn = Array.from(vertices.nn);
    const targetIds = new Set(
      (layer.shapes![0] as PathShape).flat().map((id) => (id < 0 ? ~id : id)),
    );
    expect((neighbor as PathShape).flat().some((id) => targetIds.has(id < 0 ? ~id : id))).toBe(
      true,
    );

    expect(() => toArrowTable(dataset, { layer: 'draft' })).toThrow(/ring/);
    const repaired = await adapter.runOnDatasetParsed(
      [
        { name: 'target', options: { target: 'draft' } },
        {
          name: 'clean',
          options: {
            rewind: true,
            only_arcs: true,
            no_arc_dissolve: true,
            allow_empty: true,
            no_snap: true,
          },
        },
      ],
      adapter.copyDataset(dataset),
    );
    expect(layer.shapes![0]).toEqual(brokenShape);
    expect(ringRefs(repaired.layers[0]!.shapes![0])).toEqual(normalizedShape);
    expect(repaired.layers[0]!.shapes![1]).toEqual(neighbor);
    expect(repaired.layers[0]!.shapes![2]).toBeNull();
    expect(repaired.layers[0]!.data?.getRecords?.()).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(Array.from(repaired.arcs!.getVertexData!().xx)).toEqual(xx);
    expect(Array.from(repaired.arcs!.getVertexData!().yy)).toEqual(yy);
    expect(Array.from(repaired.arcs!.getVertexData!().nn)).toEqual(nn);
    expect(repaired.layers[1]!.shapes).toEqual([neighbor]);
    expect(repaired.layers[1]!.data?.getRecords?.()).toEqual([{ label: 'untouched' }]);
    for (const encoding of ['native', 'wkb'] as const) {
      const table = toArrowTable(repaired, { encoding, layer: 'draft' });
      const geometry = table.getChild('geometry')!;
      expect(geometry.isValid(0)).toBe(true);
      expect(geometry.isValid(1)).toBe(true);
      expect(geometry.isValid(2)).toBe(false);
      const roundTrip = fromArrowTable(table);
      const paths = adapter.exportPathData(
        roundTrip.layers[0]!.shapes![0] as PathShape,
        roundTrip.arcs!,
        'polygon',
      ).pathData;
      expect(paths).toHaveLength(5);
      expect(paths.filter((path) => path.area! > 0)).toHaveLength(3);
      expect(paths.reduce((sum, path) => sum + path.area!, 0)).toBe(132);
    }

    const { map, target, draw } = await createPolygonDrawing();
    await draw(square);
    const [featureId] = map.features.ids(target).items;
    const feature = { ...target, featureId };
    const before = map.features.get(feature, { geometry: true });
    map.selection.set([feature]);
    const [file] = adapter.exportFileContent(
      { ...repaired, layers: [repaired.layers[0]] },
      { format: 'geojson' },
    );
    const [{ geometry }] = JSON.parse(String(file.content)).features;
    await map.mutation.apply({
      base: [map.features.snapshot(target)],
      changes: [{ type: 'feature.replace', target: feature, geometry }],
    });
    expect(map.selection.getAll()).toEqual([feature]);
    const current = map.features.get(feature, { geometry: true });
    expect(current.properties).toEqual(before.properties);
    expect(current.geometry).toMatchObject({
      type: 'MultiPolygon',
      coordinates: expect.any(Array),
    });
    expect(await map.undoAsync()).toBe(true);
    expect(map.features.get(feature, { geometry: true })).toMatchObject({
      geometry: before.geometry,
      properties: before.properties,
    });
    expect(map.features.snapshot(target).revision).toBeGreaterThan(current.snapshot.revision);
    expect(await map.redoAsync()).toBe(true);
    expect(map.features.get(feature, { geometry: true })).toMatchObject({
      geometry: current.geometry,
      properties: current.properties,
    });
  });

  it.each<{ points: [number, number][] }>([
    {
      points: [
        [12, 0],
        [16, 4],
        [12, 4],
        [15, 0],
        [12, 0],
      ],
    },
    {
      points: [
        [12, 0],
        [13, 0],
        [14, 0],
        [12, 0],
      ],
    },
    {
      points: [
        [10, 0],
        [11, NaN],
        [11, 1],
        [10, 0],
      ],
    },
  ])(
    'rejects ambiguous repair candidates without changing selection or history: $points',
    async ({ points }) => {
      const { map, target, draw, dataset } = await createPolygonDrawing();
      await draw(square);
      const [featureId] = map.features.ids(target).items;
      const selected = { ...target, featureId };
      map.selection.set([selected]);
      const original = await dataset();
      const backup = structuredClone(original.layers[0].shapes);
      const snapshot = map.features.snapshot(target);
      await expect(
        map.editing.advanced({ type: 'addPart', target, featureId, coordinates: points }),
      ).rejects.toThrow();
      expect(map.features.snapshot(target)).toEqual(snapshot);
      expect(map.selection.getAll()).toEqual([selected]);
      expect((await dataset()).layers[0].shapes).toEqual(backup);
      expect(original.layers[0].shapes).toEqual(backup);
      expect(await map.undoAsync()).toBe(true);
      expect(map.features.ids(target).items).toHaveLength(0);
      expect(map.history.canUndo()).toBe(false);
    },
  );
});

it('mounts selection listeners on real stable IDs and exposes detached, bounds-checked topology coordinates', async () => {
  const { map, target, draw, dataset } = await createPolygonDrawing();
  await draw(square);
  const [featureId] = map.features.ids(target).items;
  const feature = { ...target, featureId };
  const listener = vi.fn();
  const detach = map.on('selection', listener);
  map.selection.set([feature]);
  expect(map.selection.has(feature)).toBe(true);
  expect(listener).toHaveBeenCalledExactlyOnceWith([feature]);
  detach();
  map.selection.clear();
  expect(listener).toHaveBeenCalledOnce();
  const [arc] = map.topology.parts(feature)[0];
  const vertex = map.topology.vertex(arc, 0);
  const { coordinate } = map.topology.inspect(vertex);
  const before = structuredClone(coordinate);
  coordinate[0] += 20;
  expect(map.topology.inspect(vertex).coordinate).toEqual(before);
  const copy = await dataset();
  const shape = structuredClone(copy.layers[0].shapes);
  copy.layers[0].shapes![0] = null;
  expect((await dataset()).layers[0].shapes).toEqual(shape);
  expect(() => map.topology.vertex(arc, Number.NaN)).toThrow();
  expect(() => map.topology.vertex(arc, -1)).toThrow();
  expect(() => map.topology.vertex(arc, 100)).toThrow();
  expect(map.topology.inspect(vertex).coordinate).toEqual(before);
});

it('publishes once when the browser follows a closing click with a double click', async () => {
  const { map, target, click, send } = await createPolygonDrawing();
  const failed = vi.fn(),
    writes = vi.fn();
  const committed = Promise.withResolvers<void>();
  map.on('commit', writes);
  map.on('error', failed);
  map.once('commit', () => {
    committed.resolve();
  });
  for (const point of square) click(point);
  click([-4.6, -5]);
  send('dblclick', [-4.6, -5]);
  await committed.promise;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(writes).toHaveBeenCalledOnce();
  expect(failed).not.toHaveBeenCalled();
  expect(map.editing.previewing).toBe(false);
  expect(map.features.ids(target).items).toHaveLength(1);
  expect(map.features.bounds({ ...target, featureId: map.features.ids(target).items[0] })).toEqual([
    -5, -5, 5, 5,
  ]);
});

it('discards a non-finite pointer sample from a collapsed canvas without inserting a draft', async () => {
  const { map, target, click, key, draw } = await createPolygonDrawing();
  const canvas = map.getContainer().querySelector('canvas')!;
  const before = map.features.snapshot(target);
  const error = Promise.withResolvers<unknown>();
  map.once('error', (event) => {
    error.resolve(event.error);
  });
  click([0, 0]);
  const layout = vi
    .spyOn(canvas, 'getBoundingClientRect')
    .mockReturnValue(new DOMRect(20, 10, 0, 200));
  try {
    click([4, 0]);
  } finally {
    layout.mockRestore();
  }
  click([4, 4]);
  expect(key('Enter')).toBe(true);
  await expect(error.promise).resolves.toBeInstanceOf(Error);
  expect(map.features.snapshot(target)).toEqual(before);
  expect(map.features.ids(target).items).toHaveLength(0);
  expect(map.history.canUndo()).toBe(false);
  map.tools.cancel();
  await draw(square);
  expect(map.features.ids(target).items).toHaveLength(1);
});
