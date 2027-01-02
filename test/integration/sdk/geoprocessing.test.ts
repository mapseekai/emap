import { expect, it, onTestFinished, vi } from 'vitest';
import { createWorkspace, CRSDefinitions } from '../../../src';
import type { SourceLayerRef } from '../../../src';
import { analysisPreset } from '../../../src/runtime/plugins/analysis';
import { historyPlugin } from '../../../src/runtime/plugins/editing/mutation';

const polygon = (x: number, y: number, size: number) => ({
  type: 'Polygon',
  coordinates: [
    [
      [x, y],
      [x, y + size],
      [x + size, y + size],
      [x + size, y],
      [x, y],
    ],
  ],
});
function sample(shape: object, index: number) {
  return {
    type: 'Feature',
    id: 'r' + index,
    properties: {
      ward: index < 2 ? 'west' : 'east',
      count: [2, 6, 4][index],
      name: 'Lot ' + index,
    },
    geometry: shape,
  };
}
const surfaces = [polygon(0, 0, 10), polygon(10, 0, 10), polygon(20, 0, 10)];
const geometry = { type: 'FeatureCollection', features: surfaces.map(sample) };
async function open(data: object = geometry) {
  const w = await createWorkspace({
    preset: analysisPreset,
    plugins: [historyPlugin],
    crs: CRSDefinitions.WebMercator,
  });
  onTestFinished(() => w.dispose());
  const load = async (id: string, raw: object) => {
    await w.addSource(
      id,
      { type: 'vector', crs: CRSDefinitions.WebMercator, data: raw },
      { target: 'new' },
    );
    return { sourceId: id, dataLayerId: w.getSource(id)!.getLayers()[0].id };
  };
  const target = await load('blocks', data);
  await w.history.clear();
  const feature = (index: number) => ({ ...target, featureId: 'r' + index });
  const input = { type: 'layer' as const, ref: target };
  const read = (layer: SourceLayerRef = target) =>
    w.features.page(layer, { geometry: true }).items.map((row) => ({
      id: row.feature.featureId,
      geometry: row.geometry,
      properties: row.properties,
    }));
  const commit = vi.fn();
  w.on('commit', commit);
  return { w, input, load, commit, target, read, feature };
}

const masks = ['geometry.clip', 'geometry.erase'] as const;
it.each(masks)(
  '%s accepts equivalent polygon masks and native bounds, keeping input attributes and topology stable',
  async (id) => {
    const { w, input, target, read, load } = await open();
    const mask = await load('mask', polygon(-2, -2, 16));
    const original = read();
    const before = w.features.snapshot(target);
    const result = await w.operations.run(id, { input, options: { mask } });
    const expected = id === 'geometry.clip' ? [0, 0, 14, 10] : [14, 0, 30, 10];
    expect(w.getSource(result.layer.sourceId)!.getBounds()).toEqual(expected);
    expect(read(result.layer).map((row) => row.properties?.name)).toEqual(
      id === 'geometry.clip' ? ['Lot 0', 'Lot 1'] : ['Lot 1', 'Lot 2'],
    );
    expect(w.features.snapshot(target)).toEqual(before);
    expect(read()).toEqual(original);
    const bbox = await w.operations.run(id, { input, options: { bbox: [-2, -2, 14, 14] } });
    expect(read(bbox.layer).map((x) => x.properties)).toEqual(
      read(result.layer).map((x) => x.properties),
    );
    expect(w.getSource(bbox.layer.sourceId)!.getBounds()).toEqual(expected);
    expect(result.layer.sourceId).not.toBe(target.sourceId);
    await w.history.undoAsync();
    expect(w.hasSource(bbox.layer.sourceId)).toBe(false);
    await w.history.undoAsync();
    expect(w.hasSource(result.layer.sourceId)).toBe(false);
    expect(read()).toEqual(original);
    await w.history.redoAsync();
    expect(w.getSource(result.layer.sourceId)!.getBounds()).toEqual(expected);
  },
);

it.each([
  ['geometry.dissolve', { field: 'ward' }, 'polygon', 2],
  ['geometry.dissolve', {}, 'polygon', 1],
  ['geometry.dissolve', { field: 'ward', multipart: true }, 'polygon', 2],
  ['geometry.points', { mode: 'centroid' }, 'point', 3],
  ['geometry.points', { mode: 'inner' }, 'point', 3],
  ['geometry.points', { mode: 'vertices' }, 'point', undefined],
  ['geometry.points', { mode: 'midpoints' }, 'point', undefined],
  ['geometry.lines', {}, 'polyline', undefined],
  ['geometry.innerlines', {}, 'polyline', undefined],
  ['geometry.explode', {}, 'polygon', 3],
  ['geometry.mosaic', { noSnap: true }, 'polygon', 3],
  ['geometry.snap', { interval: 0.02 }, 'polygon', 3],
  ['geometry.clean', {}, 'polygon', 3],
  ['geometry.simplify', { percentage: 0.75, method: 'weighted', keepShapes: true }, 'polygon', 3],
  ['geometry.simplify', { interval: 0.01, method: 'dp', keepShapes: true }, 'polygon', 3],
  ['geometry.simplify', { percentage: 1, method: 'visvalingam', keepShapes: true }, 'polygon', 3],
] as const)(
  'executes %s with %j against native geometry and publishes one independently versioned result',
  async (id, options, type, count) => {
    const { w, read, input, commit } = await open();
    const before = read();
    const catalog = w.getSources().map((s) => s.id);
    const { layer, kind } = (await w.operations.runDynamic(id, { input, options })) as {
      layer: SourceLayerRef;
      kind: string;
    };
    expect(kind).toBe('published');
    expect(w.getSources()).toHaveLength(catalog.length + 1);
    expect(catalog).not.toContain(layer.sourceId);
    const observed = w.features.describe(layer);
    expect(observed.geometryType).toBe(type);
    if (count === undefined) expect(observed.count).toBeGreaterThan(0);
    else expect(observed.count).toBe(count);
    expect(
      read(layer).every(
        (x) => x.geometry && 'coordinates' in x.geometry && x.geometry.coordinates.length,
      ),
    ).toBeTruthy();
    expect(read()).toEqual(before);
    expect(commit).toHaveBeenCalledOnce();
    expect(w.getSource(layer.sourceId)?.getCRS()).toEqual(CRSDefinitions.WebMercator);
    const visible = read(layer);
    await w.history.undoAsync();
    expect(read()).toEqual(before);
    expect(w.hasSource(layer.sourceId)).toBe(false);
    await w.history.redoAsync();
    expect(read(layer)).toEqual(visible);
  },
);

it.each([1, 5])(
  'buffers projected point coordinates by %i native metres and leaves the source as a point',
  async (distance) => {
    const geo = {
      type: 'Feature',
      id: 'station',
      geometry: { type: 'Point', coordinates: [100, 90] },
      properties: { text: 'station' },
    };
    const { w, input, target, read } = await open(geo);
    const { layer } = await w.operations.run('geometry.buffer', {
      input,
      options: { distance, units: 'meters' },
    });
    const bounds = w.getSource(layer.sourceId)!.getBounds()!;
    expect(w.getSource(target.sourceId)?.getBounds()).toEqual([100, 90, 100, 90]);
    expect(w.features.describe(layer).geometryType).toBe('polygon');
    expect(w.features.describe(target).geometryType).toBe('point');
    for (const [index, expected] of [
      100 - distance,
      90 - distance,
      100 + distance,
      90 + distance,
    ].entries())
      expect(bounds[index]).toBeCloseTo(expected, 1);
    expect(read(layer)[0].properties?.text).toBe('station');
  },
);

it('undoes one replacement, preserves IDs despite display order, and reuses the same shape only for the selected row', async () => {
  const { w, input, target, read, feature } = await open();
  const before = read();
  const snapshot = w.features.snapshot(target);
  const subset = { type: 'features' as const, refs: [feature(1)], snapshot };
  const published = await w.operations.run('geometry.clip', {
    input: subset,
    options: { bbox: [11, -1, 18, 11] },
  });
  expect(read(published.layer)).toHaveLength(1);
  expect(w.getSource(published.layer.sourceId)?.getBounds()).toEqual([11, 0, 18, 10]);
  expect(read()).toEqual(before);
  await w.operations.execute({
    id: 'geometry.simplify',
    input: { input, options: { percentage: 0.8, keepShapes: true } },
    output: { mode: 'replace', target },
  });
  expect(w.features.ids(target).items).toEqual(['r0', 'r1', 'r2']);
  const changed = w.features.snapshot(target);
  expect(changed).not.toEqual(snapshot);
  await expect(
    w.operations.run('geometry.clip', { input: subset, options: { bbox: [11, -1, 18, 11] } }),
  ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  await w.history.undoAsync();
  expect(read()).toEqual(before);
});

it('runs real projection in native space, requiring an explicit target policy for a coordinate-system replacement', async () => {
  const { w, input, read, target } = await open();
  const old = read();
  const published = await w.operations.run('geometry.reproject', { input, crs: 'EPSG:4326' });
  expect(w.getSource(published.layer.sourceId)?.getCRS()?.coordinateSystem).toBe('EPSG:4326');
  expect(w.getSource(published.layer.sourceId)!.getBounds()![2]).toBeCloseTo(0.00026949, 7);
  expect(read(published.layer).map((row) => row.properties)).toEqual(
    old.map((row) => row.properties),
  );
  await expect(
    w.operations.execute({
      id: 'geometry.reproject',
      input: { input, crs: 'EPSG:4326' },
      output: { mode: 'replace', target },
    }),
  ).rejects.toMatchObject({ code: 'CRS_CONFLICT' });
  expect(read()).toEqual(old);
});

it.each([
  ['geometry.dissolve', { field: 'missing' }],
  ['geometry.dissolve', { calc: 'sum(value)' }],
  ['geometry.dissolve', { field: 7 }],
  ['geometry.dissolve', { field: 'ward,other' }],
  ['geometry.dissolve', { multipart: 'true' }],
  ['geometry.clean', { allowGaps: 1 }],
  ['geometry.clean', { onlyPolygons: 'false' }],
  ['geometry.union', {}],
  ['geometry.union', { maskLayerId: 'other' }],
  ['geometry.clip', { bbox: [0, 1, 2, 1] }],
  ['geometry.clip', { bbox: [0, 1, 0, 2] }],
  ['geometry.clip', { bbox: [0, 1, 2, 3], maskLayerId: 'roads' }],
  ['geometry.clip', { bbox: [0, 1, 2, 3], mask: { sourceId: 'blocks', dataLayerId: 'bad' } }],
  ['geometry.erase', { bbox: [2, 2, 1, 1] }],
  ['geometry.erase', { bbox: [0, 0, 1] }],
  ['geometry.erase', { mask: { sourceId: 'absent', dataLayerId: 'absent' } }],
  ['geometry.clip', { bbox: [0, 0, 2, 3], cleanup: true }],
  ['geometry.buffer', { distance: 0, units: 'meters' }],
  ['geometry.buffer', { distance: -1, units: 'meters' }],
  ['geometry.buffer', { distance: Number.NaN, units: 'meters' }],
  ['geometry.buffer', { distance: Infinity, units: 'dataset' }],
  ['geometry.buffer', { distance: 1, units: 'degrees' }],
  ['geometry.buffer', { distance: '3', units: 'dataset' }],
  ['geometry.buffer', { distance: 1 }],
  ['geometry.buffer', { units: 'meters' }],
  ['geometry.snap', { interval: null }],
  ['geometry.snap', { interval: -1 }],
  ['geometry.snap', { interval: 0 }],
  ['geometry.mosaic', { noSnap: true, snapInterval: 1 }],
  ['geometry.mosaic', { calc: 'max(value)' }],
  ['geometry.mosaic', { snapInterval: NaN }],
  ['geometry.lines', { fields: 'name,ward' }],
  ['geometry.lines', { fields: ['ward', 'count'] }],
  ['geometry.points', {}],
  ['geometry.points', { mode: 'unknown' }],
  ['geometry.points', { mode: 'vertices', endpoints: true }],
  ['geometry.polygons', { field: 'name' }],
  ['geometry.explode', { filter: 'secret' }],
  ['geometry.simplify', {}],
  ['geometry.simplify', { percentage: -1 }],
  ['geometry.simplify', { percentage: 120 }],
  ['geometry.simplify', { interval: 0 }],
  ['geometry.simplify', { percentage: 50, interval: 1 }],
  ['geometry.simplify', { interval: 1, resolution: '512x512' }],
  ['geometry.simplify', { resolution: '12x-21' }],
  ['geometry.simplify', { percentage: 1, method: 'arbitrary' }],
  ['geometry.simplify', { interval: 1, method: 'dp', weighting: 1 }],
  ['geometry.simplify', { percentage: 1, keepShapes: 1 }],
] as const)(
  'rejects invalid %s options %j before executing and keeps geometry and history pinned',
  async (id, options) => {
    const { w, input, commit, target, read } = await open();
    const state = read(),
      version = w.features.snapshot(target);
    await expect(w.operations.runDynamic(id, { input, options })).rejects.toThrow();
    expect(commit).not.toHaveBeenCalled();
    expect(read()).toEqual(state);
    expect(w.features.snapshot(target)).toEqual(version);
    expect(w.getSources()).toHaveLength(1);
    expect(w.history.canUndo()).toBe(false);
  },
);

it.each(['geometry.erase', 'geometry.clip', 'geometry.union', 'geometry.mosaic'] as const)(
  'checks the right operand of %s as another native polygon binding before dispatch',
  async (id) => {
    const { w, load, input, target, read } = await open();
    const other = await load('other', { type: 'Point', coordinates: [2, 8] });
    await w.history.clear();
    const original = read();
    for (const mask of [
      other,
      target,
      { sourceId: 'blocks', dataLayerId: 'missing' },
      { sourceId: 'missing', dataLayerId: target.dataLayerId },
    ]) {
      await expect(w.operations.runDynamic(id, { input, options: { mask } })).rejects.toThrow();
      expect(read()).toEqual(original);
      expect(w.getSources()).toHaveLength(2);
      expect(w.history.canUndo()).toBe(false);
    }
  },
);
