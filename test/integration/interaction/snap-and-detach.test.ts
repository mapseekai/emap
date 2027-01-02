// @vitest-environment jsdom
import { composePresets, editorPreset, indexPlugin } from '@mapseekai/emap';
import { it, expect, vi } from 'vitest';
import { mount, locations, layer } from '../sdk/display-host';
import { canvasInput } from './canvas-input';
import {
  areas,
  line,
  AREAS,
  EDGES,
  BOUNDARY,
  MIDPOINT,
  MOVED,
  CRS,
} from '../../fixtures/workspace/shared-project';

it('snaps drawing to visible vertices and segment interiors in CSS pixels, with explicit switches', async () => {
  const map = await mount({ crs: CRS, pixelRatio: 2 }, true);
  const { target } = await locations(map);
  map.addLayer(layer());
  const { click } = canvasInput(map);
  map.editing.setTarget(target, { name: 'new', population: 2 });
  expect(map.editing.snap(map.project(0.4, 0))).toBeUndefined();
  map.editing.setSnapping({ pixels: 5, vertices: true, segments: false });
  expect(map.editing.snap(map.project(0.51, 0))).toBeUndefined();
  expect(map.editing.snap(map.project(0.4, 0))).toMatchObject({
    kind: 'vertex',
    coordinate: [0, 0],
  });
  map.tools.activate('draw');
  const event = Promise.withResolvers<void>();
  map.once('commit', () => {
    event.resolve();
  });
  map.once('error', ({ error }) => {
    event.reject(error);
  });
  click([0.4, 0.1]);
  await event.promise;
  const last = map.features.ids(target).items.at(-1);
  if (last === undefined) throw new Error('No drawing');
  expect(map.features.bounds({ ...target, featureId: last })).toEqual([0, 0, 0, 0]);
  map.editing.setSnapping(undefined);
  expect(map.editing.snap(map.project(0.4, 0.1))).toBeUndefined();
});

it.each([false, true])(
  'uses projected display geometry for a crossing edge even when neither endpoint is in the snap window, reverse=%s',
  async (reverse) => {
    const map = await mount(
      { crs: CRS, preset: composePresets(editorPreset, { workspace: [indexPlugin] }) },
      true,
    );
    const coords = [
      [92, 31],
      [110, 31],
    ];
    await map.addSource(EDGES, line(EDGES, reverse ? coords.toReversed() : coords, 'C'), {
      sourceCrs: CRS,
    });
    map.addLayer({ source: EDGES, type: 'line', id: 'boundaries' });
    canvasInput(map);
    map.jumpTo({ center: MIDPOINT, scale: 80 });
    vi.advanceTimersToNextFrame();
    map.editing.setSnapping({ pixels: 6, vertices: true, segments: false });
    const pixel = map.project(101, 31.05);
    expect(map.editing.snap(pixel)).toBeUndefined();
    map.editing.setSnapping({ pixels: 6, vertices: false, segments: true });
    expect(map.editing.snap(pixel)).toMatchObject({ kind: 'segment', coordinate: MIDPOINT });
    map.setLayerVisibility('boundaries', false);
    expect(map.editing.snap(pixel)).toBeUndefined();
    vi.advanceTimersToNextFrame();
    expect(map.editing.snap(pixel)).toBeUndefined();
  },
);

it('resolves every endpoint owner from warm partitions through commit, undo and redo', async () => {
  const map = await mount(
    { crs: CRS, preset: composePresets(editorPreset, { workspace: [indexPlugin] }) },
    true,
  );
  await map.addSources([areas(), line(EDGES, BOUNDARY, 'C')]);
  map.addLayer({ id: 'fill', type: 'fill', source: AREAS });
  map.addLayer({ id: 'road', type: 'line', source: EDGES });
  canvasInput(map);
  map.jumpTo({ center: [101, 30], scale: 80 });
  vi.advanceTimersToNextFrame();
  const hit = map.editing.nearestVertex(map.project(101, 30))!;
  const indexes = map.workspace.services.require('indexes');
  const cold = () =>
    expect(indexes.stats(hit.feature)).toMatchObject({ nodeBytes: 0, usageBytes: 0 });
  cold();
  await map.editing.beginVertex(hit);
  cold();
  map.editing.preview([101.125, 30]);
  const result = await map.editing.finish();
  if (!result.changed) throw new Error('Expected a shared edit');
  const owners = result.result.impact.features;
  if (typeof owners === 'string') throw new Error('Expected exact owners');
  expect(owners.map(({ featureId }) => featureId).sort()).toEqual(['A', 'B', 'C']);
  for (const [i, x] of [101.125, 101, 101.125].entries()) {
    if (i === 1) expect(await map.undoAsync()).toBe(true);
    if (i === 2) expect(await map.redoAsync()).toBe(true);
    vi.advanceTimersToNextFrame();
    const hits = map.queryRenderedFeatures(map.project(x, 30), 1);
    expect(hits.map((hit) => hit.kind === 'vector' && hit.feature.featureId).sort()).toEqual([
      'A',
      'B',
      'C',
    ]);
    cold();
  }
});

it.each([false, true])(
  'checks a hidden read-only owner even when its partition is warm: %s',
  async (warm) => {
    const map = await mount(
      { crs: CRS, preset: composePresets(editorPreset, { workspace: [indexPlugin] }) },
      true,
    );
    await map.addSources([areas(), { ...line(EDGES, BOUNDARY, 'C'), readOnly: true }]);
    map.addLayer({ id: 'fill', type: 'fill', source: AREAS });
    if (warm) map.addLayer({ id: 'road', type: 'line', source: EDGES });
    canvasInput(map);
    map.jumpTo({ center: [101, 30], scale: 80 });
    vi.advanceTimersToNextFrame();
    if (warm) {
      map.setLayerVisibility('road', false);
      vi.advanceTimersToNextFrame();
    }
    const hit = map.editing.nearestVertex(map.project(101, 30))!;
    expect(hit.feature.sourceId).toBe(AREAS);
    await expect(async () => map.editing.beginVertex(hit)).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    expect(map.editing.previewing).toBe(false);
    await expect(
      map.mutation.apply({
        base: [hit.snapshot],
        changes: [{ type: 'vertex.move', target: hit.vertex, coordinate: [101.25, 30] }],
      }),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(map.features.snapshot(hit.feature)).toEqual(hit.snapshot);
    const { usageBytes } = map.workspace.services.require('indexes').stats(hit.feature);
    expect(usageBytes > 0).toBe(!warm);
  },
);

it('begins and cancels a shared endpoint preview without constructing all node links', async () => {
  const map = await mount(
    { crs: CRS, preset: composePresets(editorPreset, { workspace: [indexPlugin] }) },
    true,
  );
  await map.addSources([areas(), line(EDGES, BOUNDARY, 'C')]);
  map.addLayer({ id: 'fill', type: 'fill', source: AREAS });
  canvasInput(map);
  map.jumpTo({ center: [101, 30], scale: 80 });
  vi.advanceTimersToNextFrame();
  const hit = map.editing.nearestVertex(map.project(101, 30))!;
  const indexes = map.workspace.services.require('indexes');
  expect(indexes.stats(hit.feature).nodeBytes).toBe(0);
  await map.editing.beginVertex(hit);
  map.editing.preview([101.125, 30]);
  expect(map.editing.previewing).toBe(true);
  map.editing.cancel();
  expect(indexes.stats(hit.feature).nodeBytes).toBe(0);
  expect(map.features.snapshot(hit.feature)).toEqual(hit.snapshot);
});

it('moves one polygon off a protected shared arc, saves only that owner, and undoes the topology split', async () => {
  const map = await mount(
    { crs: CRS, preset: composePresets(editorPreset, { workspace: [indexPlugin] }) },
    true,
  );
  await map.addSources([areas(), { ...line(EDGES, BOUNDARY, 'C'), readOnly: true }]);
  const feature = (sourceId: string, featureId: string) => {
    const layer = map.getSource(sourceId)?.getLayers()[0];
    if (!layer) throw new Error('Missing layer');
    return { sourceId, dataLayerId: layer.id, featureId };
  };
  const west = feature(AREAS, 'A'),
    east = feature(AREAS, 'B'),
    lineRef = feature(EDGES, 'C');
  map.addLayer({ id: 'fill', type: 'fill', source: AREAS });
  canvasInput(map);
  map.jumpTo({ center: MIDPOINT, scale: 80 });
  vi.advanceTimersToNextFrame();
  const pick = map.editing.nearestVertex(map.project(...MIDPOINT));
  if (!pick) throw new Error('No shared vertex');
  const snapshot = map.features.snapshot(west);
  const original = map.features.get(west, { geometry: true }).geometry;
  const neighbor = map.features.get(east, { geometry: true }).geometry;
  const boundary = map.features.get(lineRef, { geometry: true }).geometry;
  const drag = { ...pick, feature: west };
  await expect(map.editing.beginVertex(drag)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await map.history.clear();
  await map.editing.beginVertex(drag, { detach: true });
  for (let i = 0; i < 200; i++) map.editing.preview([MOVED[0], MOVED[1] + i * 0.0001]);
  map.editing.preview(MOVED);
  expect(map.features.get(west, { geometry: true }).geometry).toEqual(original);
  expect(map.features.snapshot(west)).toEqual(snapshot);
  const outcome = await map.editing.finish();
  if (!outcome.changed) throw new Error('Expected a local edit');
  expect(outcome.result.impact.sourceIds).toEqual([AREAS]);
  expect(outcome.result.impact.features).toEqual([west]);
  expect(map.features.bounds(west)).toEqual([100, 30, 101.25, 32]);
  expect(map.features.get(east, { geometry: true }).geometry).toEqual(neighbor);
  expect(map.features.get(lineRef, { geometry: true }).geometry).toEqual(boundary);
  expect(await map.undoAsync()).toBe(true);
  expect(map.features.get(west, { geometry: true }).geometry).toEqual(original);
  expect(map.canUndo()).toBe(false);
  expect(await map.redoAsync()).toBe(true);
  expect(map.features.bounds(west)).toEqual([100, 30, 101.25, 32]);
});

it.each([0, -1, NaN, Infinity])(
  'rejects nonpositive or unbounded snap radius %s',
  async (pixels) => {
    const map = await mount({}, true);
    expect(() => map.editing.setSnapping({ pixels })).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  },
);
it('snaps to the dragged edge beyond its stored bounds and drops the former position until cancellation', async () => {
  const map = await mount({ crs: CRS }, true);
  await map.addSources([line(EDGES, BOUNDARY, 'C')]);
  map.addLayer({ id: 'road', type: 'line', source: EDGES });
  map.jumpTo({ center: MIDPOINT, scale: 80 });
  vi.advanceTimersToNextFrame();
  const hit = map.editing.nearestVertex(map.project(...MIDPOINT))!;
  map.editing.setSnapping({ pixels: 2 });
  await map.editing.beginVertex(hit);
  map.editing.preview(MOVED);
  expect(map.editing.snap(map.project(...MIDPOINT))).toBeUndefined();
  expect(map.editing.snap(map.project(...MOVED))).toMatchObject({
    kind: 'vertex',
    coordinate: MOVED,
  });
  expect(map.editing.snap(map.project(101.125, 30.5))).toMatchObject({
    kind: 'segment',
    coordinate: [101.125, 30.5],
  });
  map.editing.cancel();
  expect(map.editing.snap(map.project(...MOVED))).toBeUndefined();
  expect(map.editing.snap(map.project(...MIDPOINT))).toMatchObject({
    kind: 'vertex',
    coordinate: MIDPOINT,
  });
});
