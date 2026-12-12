import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Bounds, Emap, TopologySource } from '../../../src/index';
import { asMutableTopologySource } from '../../../src/domain/source/source';
import { FeatureEventDispatcher } from '../../../src/engine/core/feature-event-dispatcher';
import { getDefaultMapshaperAdapter } from '../../../src/integrations/mapshaper/adapter';
import type { ReadonlyMapshaperLayer } from '../../../src/shared/types/mapshaper-types';

const UUID = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;

function layerId(layer: ReadonlyMapshaperLayer | undefined): string {
  const id = layer?.id;
  expect(id).toMatch(UUID);
  if (!id) throw new Error('Expected a native layer UUID');
  return id;
}

describe('native layer identity', () => {
  let map: Emap;

  beforeEach(async () => {
    map = await Emap.create({ preset: 'headless', useWorker: false });
  });

  afterEach(async () => {
    await map.dispose();
  });

  async function addPoints(sourceId: string, names: Array<string | undefined>, count = 1) {
    const source = new TopologySource(sourceId);
    const adapter = getDefaultMapshaperAdapter();
    await source.replaceDataset({
      info: { crs_string: 'EPSG:4326' },
      layers: names.map((name) => ({
        name,
        geometry_type: 'point',
        shapes: Array.from({ length: count }, (_, index) => [[index, index]]),
        data: adapter.createDataTable(Array.from({ length: count }, () => ({ key: 'A' }))),
      })),
    });
    await map.addSource(sourceId, source);
    return source;
  }

  it('assigns a UUID to each newly created native layer', async () => {
    const first = await map.createLayer('line', {
      name: 'lines',
      geometryType: 'polyline',
      crs: 'EPSG:4326',
    });
    const second = await map.createLayer('point', {
      name: 'points',
      geometryType: 'point',
      crs: 'EPSG:4326',
    });
    expect(layerId(first.getLayers()[0])).not.toBe(layerId(second.getLayers()[0]));
  });

  it('resolves the live read view by UUID, name, or index through an edit and undo', async () => {
    const source = await addPoints('towns', ['roads', 'points']);
    const layer = source.getLayers()[1];
    const id = layerId(layer);

    expect(map.layers.resolve('towns', id)).toBe(layer);
    expect(map.layers.resolve('towns', 'points')).toBe(layer);
    expect(map.layers.resolve('towns', 1)).toBe(layer);
    expect(map.ctx.document.layers.resolve('towns', { name: 'points' })).toBe(layer);

    const ref = { source: 'towns', layer: id, id: 0 };
    expect(map.attributes.setFeatureProperty(ref, 'key', 'B').ok).toBe(true);
    expect(map.layers.resolve('towns', 1)?.data?.getRecordAt?.(0)).toEqual({ key: 'B' });
    expect(map.undo()).toBe(true);
    expect(map.layers.resolve('towns', id)?.data?.getRecordAt?.(0)).toEqual({ key: 'A' });
  });

  it('rebinds a named style after source refresh while an explicit UUID stays pinned', async () => {
    const filename = 'roads.geojson';
    function feature(coordinate: [number, number]) {
      return {
        type: 'Feature',
        properties: {},
        geometry: { type: 'Point', coordinates: coordinate },
      };
    }
    function bytes(data: object) {
      return new TextEncoder().encode(JSON.stringify(data));
    }

    const source = await TopologySource.fromBytes('raw', bytes(feature([1, 1])), {
      filename,
    });
    await map.addSource('raw', source, { sourceCrs: 'EPSG:4326' });
    const originalId = layerId(source.getLayers()[0]);
    const originalRef = { source: 'raw', layer: originalId, id: 0 };
    map.addLayer({ id: 'by-name', type: 'circle', source: 'raw', 'source-layer': 'roads' });
    map.addLayer({ id: 'by-id', type: 'circle', source: 'raw', 'source-layer': originalId });
    map.setLayerIcon('by-name', null);
    expect([...map.features.iterFiltered('by-name')].map(({ ref }) => ref)).toEqual([originalRef]);
    expect([...map.features.iterFiltered('by-id')].map(({ ref }) => ref)).toEqual([originalRef]);

    await source.setData({ filename, content: bytes(feature([2, 2])) });
    const refreshedId = layerId(source.getLayers()[0]);
    expect(refreshedId).not.toBe(originalId);
    expect([...map.features.iterFiltered('by-name')]).toMatchObject([
      { ref: { source: 'raw', layer: refreshedId, id: 0 }, geometry: [[2, 2]] },
    ]);
    expect([...map.features.iterFiltered('by-id')]).toEqual([]);
    expect(map.features.get(originalRef)).toBeNull();

    await source.setData({
      filename,
      content: bytes({
        type: 'Feature',
        properties: {},
        geometry: {
          type: 'GeometryCollection',
          geometries: [
            feature([3, 3]).geometry,
            {
              type: 'LineString',
              coordinates: [
                [0, 0],
                [1, 0],
              ],
            },
          ],
        },
      }),
    });
    expect(source.getLayers().map(({ name }) => name)).toEqual(['roads', 'roads']);
    expect([...map.features.iterFiltered('by-name')]).toEqual([]);

    await source.setData({ filename, content: bytes(feature([4, 4])) });
    expect([...map.features.iterFiltered('by-name')]).toMatchObject([{ geometry: [[4, 4]] }]);
    expect([...map.features.iterFiltered('by-id')]).toEqual([]);
  });

  it('rebinds customized defaults by unique name after replacing source data', async () => {
    const source = await addPoints('raw', ['roads', 'places', 'duplicate', 'duplicate']);
    const [roads, places, firstDuplicate, secondDuplicate] = map.getRenderedLayers();
    const originalIds = source.getLayers().map(layerId);
    map.setLayerLabel(roads.id, { field: 'key' });
    map.setLayerVisibility(roads.id, 'none');
    map.setPaintProperty(places.id, 'circle-color', '#ff0000');

    await source.replaceDataset({
      info: { crs_string: 'EPSG:4326' },
      layers: ['places', 'roads', 'duplicate'].map((name, index) => ({
        name,
        geometry_type: 'point',
        shapes: [[[index, index]]],
      })),
    });
    const [nextPlaces, nextRoads] = source.getLayers().map(layerId);

    expect(map.getLayer(roads.id)).toMatchObject({
      'source-layer': nextRoads,
      label: { field: 'key' },
      layout: { visibility: 'none' },
    });
    expect(map.getLayer(places.id)).toMatchObject({
      'source-layer': nextPlaces,
      paint: { 'circle-color': '#ff0000' },
    });
    expect([...map.features.iterFiltered(places.id)]).toMatchObject([
      { ref: { source: 'raw', layer: nextPlaces, id: 0 }, geometry: [[0, 0]] },
    ]);
    expect(map.getLayer(firstDuplicate.id)?.['source-layer']).toBe(originalIds[2]);
    expect(map.getLayer(secondDuplicate.id)?.['source-layer']).toBe(originalIds[3]);
  });

  it('binds a style when its name first becomes unique and keeps that UUID through rename', async () => {
    const source = await addPoints('raw', ['unrelated']);
    map.addLayer({ id: 'dots', type: 'circle', source: 'raw', 'source-layer': 'roads' });
    const pointLayer = (coordinate: number) => ({
      name: 'roads',
      geometry_type: 'point' as const,
      shapes: [[[coordinate, coordinate]]],
    });
    const info = { crs_string: 'EPSG:4326' };

    await source.replaceDataset({ info, layers: [pointLayer(1), pointLayer(2)] });
    expect(() => map.layers.resolve('raw', 'roads')).toThrow(/ambiguous/i);
    expect([...map.features.iterFiltered('dots')]).toEqual([]);
    expect(map.queryFeatures()).toEqual([]);

    await source.replaceDataset({ info, layers: [pointLayer(3)] });
    const resolvedId = layerId(source.getLayers()[0]);
    const ref = { source: 'raw', layer: resolvedId, id: 0 };
    expect([...map.features.iterFiltered('dots')]).toMatchObject([{ ref, geometry: [[3, 3]] }]);

    await source.replaceDataset({
      info,
      layers: [{ ...pointLayer(3), id: resolvedId, name: 'renamed' }, pointLayer(6)],
    });
    expect([...map.features.iterFiltered('dots')]).toMatchObject([{ ref, geometry: [[3, 3]] }]);
  });

  it('picks, selects and edits same-name layers independently', async () => {
    const data = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { status: 'initial' },
          geometry: {
            type: 'GeometryCollection',
            geometries: [
              {
                type: 'LineString',
                coordinates: [
                  [0, 0],
                  [10, 0],
                ],
              },
              { type: 'Point', coordinates: [3, 7] },
            ],
          },
        },
      ],
    };
    const source = await TopologySource.fromBytes(
      'raw',
      new TextEncoder().encode(JSON.stringify(data)),
      { filename: 'roads.geojson' },
    );
    await map.addSource('raw', source, { sourceCrs: 'EPSG:4326' });
    map.ctx.view._viewport.updateSize(320, 240);
    map.setExtent(new Bounds(0, 0, 10, 10));

    const [line, point] = source.getLayers();
    const lineId = layerId(line);
    const pointId = layerId(point);
    expect(lineId).not.toBe(pointId);
    expect(() => map.layers.resolve('raw', 'roads')).toThrow(/ambiguous/i);
    await expect(
      map.ops.projectLayer({ source: 'raw', target: 'roads', crs: 'EPSG:4326' }),
    ).resolves.toMatchObject({ ok: false, error: { kind: 'validation' } });
    await expect(
      map.ops.classifyFeatures({
        source: 'raw',
        target: 'roads',
        field: 'status',
        method: 'categorical',
        colors: ['#ff0000'],
      }),
    ).resolves.toMatchObject({ ok: false, error: { kind: 'validation' } });

    const hits = map.queryFeatures(map.project(3, 7));
    expect(hits).toHaveLength(1);
    const [hit] = hits;
    if (!hit) throw new Error('Expected a point hit');
    expect(hit).toMatchObject({ source: 'raw', layer: pointId, id: 0 });
    expect(map.features.get(hit)?.geometry).toEqual([[3, 7]]);

    const lineRef = { source: 'raw', layer: lineId, id: 0 };
    map.select([hit, lineRef]);
    expect(map.getSelection()).toEqual([{ source: 'raw', layer: pointId, id: 0 }, lineRef]);
    expect(map.attributes.setFeatureProperty(hit, 'status', 'edited').ok).toBe(true);
    expect(
      map.attributes.setFeatureProperty(
        { source: 'raw', layer: 'roads', id: 0 },
        'status',
        'wrong',
      ),
    ).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(map.features.get(hit)?.properties.status).toBe('edited');
    expect(map.features.get(lineRef)?.properties.status).toBe('initial');
    for (const format of ['geojson', 'topojson']) {
      const exported = await (await source.export({ format })).text();
      expect(exported).not.toContain(lineId);
      expect(exported).not.toContain(pointId);
    }
    expect(await map.ops.deletePart({ point: [5, 0] })).toMatchObject({ ok: true });
    expect(map.features.get(lineRef)).toBeNull();
    expect(map.getSelection()).toEqual([{ source: 'raw', layer: pointId, id: 0 }]);
  });

  it('ignores entirely hidden sources in point and box queries by display name', async () => {
    const visible = await addPoints('visible', ['roads']);
    const hidden = await addPoints('hidden', ['roads', 'roads']);
    const visibleId = layerId(visible.getLayers()[0]);
    const hiddenId = layerId(hidden.getLayers()[0]);
    map.addLayer({
      id: 'visible-roads',
      type: 'circle',
      source: 'visible',
      'source-layer': visibleId,
    });
    map.addLayer({
      id: 'hidden-roads',
      type: 'circle',
      source: 'hidden',
      'source-layer': hiddenId,
      layout: { visibility: 'none' },
    });

    const point = map.project(0, 0);
    const [x, y] = point;
    const box: [[number, number], [number, number]] = [
      [x - 1, y - 1],
      [x + 1, y + 1],
    ];
    const byName = { layers: ['roads'] };
    for (const geometry of [point, box]) {
      expect(map.queryFeatures(geometry, byName)).toMatchObject([
        { id: 0, source: 'visible', layer: visibleId },
      ]);
    }

    map.setLayerVisibility('hidden-roads', 'visible');
    for (const geometry of [point, box]) {
      expect(() => map.queryFeatures(geometry, byName)).toThrow(/ambiguous/i);
      expect(map.queryFeatures(geometry, { layers: [hiddenId] })).toMatchObject([
        { id: 0, source: 'hidden', layer: hiddenId },
      ]);
    }
  });

  it('scopes display-name event filters to the registered source', async () => {
    const selected = await addPoints('selected', ['roads']);
    await addPoints('other', ['roads', 'roads']);
    map.ctx.view._viewport.updateSize(320, 240);
    map.setExtent(new Bounds(-1, -1, 2, 2));
    const [x, y] = map.project(0, 0);
    const dispatcher = new FeatureEventDispatcher({
      queryFeatures: (geometry, options) => map.queryFeatures(geometry, options),
      unproject: (x, y) => map.unproject(x, y),
      features: map.features,
      resolveLayerId: (source, selector) => map.layers.resolve(source, selector)?.id,
    });
    const clicked = vi.fn();
    dispatcher.on('feature:click', { source: 'selected', layers: ['roads'] }, clicked);
    dispatcher.dispatch({
      kind: 'click',
      point: { x, y },
      button: 0,
      modifiers: { alt: false, ctrl: false, meta: false, shift: false },
      originalEvent: new Event('click'),
    });
    expect(clicked).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ref: { source: 'selected', layer: layerId(selected.getLayers()[0]), id: 0 },
      }),
    );
  });

  it('treats a comma in a single target name literally', async () => {
    const source = await addPoints('raw', ['A,B', 'A', 'B']);
    const target = { source: 'raw', target: 'A,B' };
    expect(
      await map.ops.joinTable({
        ...target,
        keys: ['key', 'key'],
        data: { csv: 'key,value\nA,joined\n' },
      }),
    ).toMatchObject({ ok: true });
    expect(
      await map.ops.classifyFeatures({
        ...target,
        field: 'key',
        method: 'categorical',
        categories: ['A', 'B'],
        colors: ['#ff0000', '#0000ff'],
        saveAs: 'shade',
      }),
    ).toMatchObject({ ok: true });
    expect(source.getLayers().map((layer) => layer.data?.getRecords?.()[0])).toEqual([
      { key: 'A', value: 'joined', shade: '#ff0000' },
      { key: 'A' },
      { key: 'A' },
    ]);
  });

  it.each([
    'dissolve',
    'merge',
  ] as const)('retains the styled layer after %s replaces its geometry', async (op) => {
    const source = await addPoints('raw', ['roads'], 3);
    const id = layerId(source.getLayers()[0]);
    map.addLayer({ id: 'dots', type: 'circle', source: 'raw', 'source-layer': 'roads' });
    if (op === 'merge') {
      map.select([0, 1].map((idInLayer) => ({ source: 'raw', layer: id, id: idInLayer })));
    }
    const result =
      op === 'dissolve'
        ? await map.ops.dissolveLayer({ source: 'raw', target: id })
        : await map.ops.mergeSelected();
    expect(result).toMatchObject({ ok: true });
    expect(source.getLayers()[0]).toMatchObject({ id, name: 'roads' });
    expect([...map.features.iterFiltered('dots')].length).toBeGreaterThan(0);
  });

  it('keeps UUIDs out of automatically named TopoJSON objects', async () => {
    const source = await addPoints('raw', [undefined], 3);
    const id = layerId(source.getLayers()[0]);
    map.select([0, 1].map((idInLayer) => ({ source: 'raw', layer: id, id: idInLayer })));
    expect(await map.ops.mergeSelected()).toMatchObject({ ok: true });
    const topojson = JSON.parse(await (await source.export({ format: 'topojson' })).text());
    expect(Object.keys(topojson.objects)).toEqual(['layer']);
  });

  it('keeps identity on rename and reorder and rejects a deleted layer reference', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const source = new TopologySource('raw');
    await source.replaceDataset({
      info: { crs_string: 'EPSG:4326' },
      layers: [
        { name: 'first', id: 'legacy-first', geometry_type: 'point', shapes: [[[1, 1]]] },
        { name: 'second', id: 'legacy-second', geometry_type: 'point', shapes: [[[2, 2]]] },
      ],
    });
    await map.addSource('raw', source);
    const firstId = layerId(source.getLayers()[0]);
    const secondId = layerId(source.getLayers()[1]);
    expect(map.layers.resolve('raw', 'second')?.id).toBe(secondId);
    expect(map.layers.resolve('raw', 'legacy-second')).toBeNull();
    map.addLayer({ id: 'points', source: 'raw', 'source-layer': 'second', type: 'circle' });
    map.select([{ source: 'raw', layer: 'second', id: 0 }]);
    expect(
      await map.ops.renameLayer({ source: 'raw', target: secondId, name: 'first' }),
    ).toMatchObject({ ok: true });
    expect(map.getSelection()).toEqual([{ source: 'raw', layer: secondId, id: 0 }]);
    expect(map.getLayer('points')?.['source-layer']).toBe(secondId);
    expect(source.getLayers().map(({ name, id }) => [name, id])).toEqual([
      ['first', firstId],
      ['first', secondId],
    ]);

    const dataset = asMutableTopologySource(source).getDataset();
    if (!dataset) throw new Error('Expected a loaded dataset');
    await source.replaceDataset({ ...dataset, layers: dataset.layers.toReversed() });
    expect(map.layers.resolve('raw', 0)?.id).toBe(secondId);
    expect(map.features.get({ source: 'raw', layer: firstId, id: 0 })?.geometry).toEqual([[1, 1]]);
    const oldRef = { source: 'raw', layer: secondId, id: 0 };
    expect(map.features.get(oldRef)?.geometry).toEqual([[2, 2]]);

    expect(await map.ops.dropLayer({ source: 'raw', target: secondId })).toMatchObject({
      ok: true,
    });
    const remaining = asMutableTopologySource(source).getDataset();
    if (!remaining) throw new Error('Expected the remaining native layer');
    await source.replaceDataset({
      ...remaining,
      layers: [
        ...remaining.layers,
        {
          name: 'first',
          geometry_type: 'point',
          shapes: [[[3, 3]]],
          data: adapter.createDataTable([{ status: 'new' }]),
        },
      ],
    });
    const newId = layerId(source.getLayers()[1]);
    expect(newId).not.toBe(secondId);
    expect(map.features.get(oldRef)).toBeNull();
    expect(map.attributes.setFeatureProperty(oldRef, 'status', 'stale').ok).toBe(false);
    expect(map.features.get({ source: 'raw', layer: newId, id: 0 })?.properties.status).toBe('new');
  });

  it('repairs duplicate UUIDs without routing stale UUIDs through display names', async () => {
    const source = new TopologySource('dupes');
    const id = '01890f47-6c54-7f0e-9d52-66632e413e64';
    const retired = '650f9dba-edee-459c-999d-14cee6ebe55d';
    await source.replaceDataset({
      info: { crs_string: 'EPSG:4326' },
      layers: [
        { name: 'first', id, geometry_type: 'point', shapes: [[[1, 1]]] },
        { name: retired, id, geometry_type: 'point', shapes: [[[2, 2]]] },
      ],
    });
    await map.addSource('dupes', source);
    const ids = source.getLayers().map((layer) => layerId(layer));
    expect(ids[0]).toBe(id);
    expect(new Set(ids).size).toBe(2);
    expect(map.layers.resolve('dupes', retired)).toBeNull();
    expect(map.layers.resolve('dupes', 1)?.name).toBe(retired);
  });

  it('keeps UUIDs when a legacy project snapshot is opened and saved again', async () => {
    const adapter = getDefaultMapshaperAdapter();
    const legacy = await adapter.exportDatasetsToPack(
      [
        {
          info: { crs_string: 'EPSG:4326' },
          layers: [
            { name: 'place', geometry_type: 'point', shapes: [[[1, 1]]] },
            { name: 'place', geometry_type: 'point', shapes: [[[2, 2]]] },
          ],
        },
      ],
      { compact: false },
    );
    legacy.emap = { version: 1, sources: [{ id: 'places' }] };
    await map.loadSnapshot(adapter.pack(legacy));
    const layers = map.getSource('places')?.getLayers() ?? [];
    const ids = layers.map((layer) => layerId(layer));
    expect(new Set(ids).size).toBe(2);
    const source = map.getSource('places');
    if (!source) throw new Error('Expected the restored source');
    const ordinaryMsx = await (await source.export({ format: 'msx' })).text();
    for (const id of ids) expect(ordinaryMsx).not.toContain(id);

    await map.loadSnapshot(await map.exportSnapshot({ compact: false }));
    expect(
      map
        .getSource('places')
        ?.getLayers()
        .map(({ id }) => id),
    ).toEqual(ids);
    expect(map.getCRS()).toBe('EPSG:4326');
  });
});
