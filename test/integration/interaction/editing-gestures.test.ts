// @vitest-environment jsdom
import { it, expect, vi } from 'vitest';
import { mount, locations, layer } from '../sdk/display-host';
import { canvasInput } from './canvas-input';
import type { MapInstance, XY } from '@mapseekai/emap';
import { DrawFeatureControl } from '@mapseekai/emap/controls';

async function sketch(type: 'polygon' | 'polyline' | 'point') {
  const map = await mount({}, true);
  const original =
    type === 'point'
      ? { type: 'Point', coordinates: [-10, 3] }
      : type === 'polyline'
        ? {
            type: 'LineString',
            coordinates: [
              [-10, 0],
              [-10, 4],
            ],
          }
        : {
            type: 'Polygon',
            coordinates: [
              [
                [-10, 0],
                [-10, 4],
                [-6, 4],
                [-6, 0],
                [-10, 0],
              ],
            ],
          };
  await map.addSource('original', {
    type: 'vector',
    data: { type: 'Feature', id: 100, properties: {}, geometry: original },
  });
  const layer = map.getSource('original')?.getLayers()[0];
  if (!layer) throw new Error('Missing target');
  const target = { sourceId: 'original', dataLayerId: layer.id };
  const control = new DrawFeatureControl({ source: 'original', sourceLayer: layer.id, type });
  map.addControl(control);
  map.getContainer().querySelector('button')?.click();
  expect(map.tools.active()).toBe('draw');
  expect(map.editing.getTarget()).toEqual(target);
  await map.history.clear();
  return { map, target, control, ...canvasInput(map) };
}

it('drops a preview and rejects a cached handle after switching display units', async () => {
  const map = await mount({ crs: 'EPSG:4326' }, true);
  const { ref } = await locations(map);
  map.addLayer(layer()).jumpTo({ center: [0, 0], scale: 10 });
  vi.advanceTimersToNextFrame();
  await map.history.clear();
  const hit = map.editing.nearestVertex(map.project(0, 0))!;
  await map.editing.beginVertex(hit);
  map.editing.preview([2, 3]);
  await map.setDisplayCRS('EPSG:3857');
  expect(map.editing.previewing).toBe(false);
  expect(await map.editing.finish()).toEqual({ changed: false });
  expect(map.features.bounds(ref('c'))).toEqual([0, 0, 0, 0]);
  expect(map.canUndo()).toBe(false);
  await expect(map.editing.beginVertex(hit)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  vi.advanceTimersToNextFrame();
  const fresh = map.editing.nearestVertex(map.project(0, 0))!;
  await map.editing.beginVertex(fresh);
  map.editing.preview([111319.49079327357, 0]);
  expect((await map.editing.finish()).changed).toBe(true);
  expect(map.features.bounds(ref('c'))?.[0]).toBeCloseTo(1, 8);
});

it('discards a partially drawn path when display units change', async () => {
  const { map, target, click, key } = await sketch('polyline');
  click([0, 0]);
  click([3, 3]);
  expect(map.editing.previewing).toBe(true);
  await map.setDisplayCRS('EPSG:3857');
  expect(map.editing.previewing).toBe(false);
  key('Enter');
  expect(map.features.ids(target).items).toEqual([100]);
  expect(map.canUndo()).toBe(false);
});

function published(map: MapInstance) {
  const done = Promise.withResolvers<void>();
  map.once('commit', () => {
    done.resolve();
  });
  return done.promise;
}

it.each(['point', 'polyline', 'polygon'] as const)(
  'publishes a %s sketch through actual canvas input and reuses its stable ID on redo',
  async (type) => {
    const { map, target, click, send, key } = await sketch(type);
    const original = map.features.get({ ...target, featureId: 100 }, { geometry: true });
    const changes = vi.fn();
    map.on('commit', changes);
    const committed = published(map);
    click([0, 0]);
    if (type !== 'point') {
      click([2, 1]);
      expect(key('Backspace')).toBe(true);
      click([3, 3]);
      if (type === 'polygon') {
        click([3, 0]);
        send('dblclick', [3, 0]);
      } else expect(key('Enter')).toBe(true);
    }
    await committed;
    expect(changes).toHaveBeenCalledOnce();
    expect(map.editing.previewing).toBe(false);
    const ids = map.features.ids(target).items;
    expect(ids).toHaveLength(2);
    const added = { ...target, featureId: ids[1] };
    const output = map.features.get(added, { geometry: true }).geometry;
    if (type === 'point')
      expect(output).toMatchObject({ type: 'Point', coordinates: [0, expect.closeTo(0)] });
    else if (type === 'polyline')
      expect(output).toMatchObject({
        type: 'LineString',
        coordinates: [
          [0, expect.closeTo(0)],
          [3, 3],
        ],
      });
    else
      expect(output).toMatchObject({
        type: 'Polygon',
        coordinates: [expect.arrayContaining([[3, 3]])],
      });
    expect(map.features.get({ ...target, featureId: 100 }, { geometry: true }).geometry).toEqual(
      original.geometry,
    );
    expect(await map.undoAsync()).toBe(true);
    expect(map.features.ids(target).items).toEqual([100]);
    expect(await map.redoAsync()).toBe(true);
    expect(map.features.get(added, { geometry: true }).geometry).toEqual(output);
  },
);

it.each(['Escape', 'replacement', 'control removal', 'target change', 'dispose'])(
  'discards the active sketch on %s without a publication',
  async (action) => {
    const { map, control, target, click, key } = await sketch('polygon');
    const editing = map.editing;
    const snapshot = map.features.snapshot(target);
    const commit = vi.fn();
    map.on('commit', commit);
    click([0, 1]);
    click([2, 4]);
    expect(editing.previewing).toBe(true);
    switch (action) {
      case 'Escape':
        key('Escape');
        break;
      case 'replacement':
        map.tools.activate('select');
        break;
      case 'control removal':
        map.removeControl(control);
        break;
      case 'target change':
        editing.setTarget(undefined);
        break;
      case 'dispose':
        await map.dispose();
        break;
    }
    if (action !== 'dispose') {
      expect(editing.previewing).toBe(false);
      expect(map.features.snapshot(target)).toEqual(snapshot);
      expect(map.history.canUndo()).toBe(false);
    }
    expect(commit).not.toHaveBeenCalled();
  },
);

it('rejects a premature line completion and permits correction without an empty history step', async () => {
  const { map, target, click, key } = await sketch('polyline');
  const error = Promise.withResolvers<unknown>();
  map.once('error', ({ error: failure }) => {
    error.resolve(failure);
  });
  click([0, 1]);
  key('Enter');
  await expect(error.promise).resolves.toBeInstanceOf(RangeError);
  expect(map.canUndo()).toBe(false);
  expect(map.features.ids(target).items).toEqual([100]);
  const commit = published(map);
  click([1, 2]);
  key('Enter');
  await commit;
  expect(map.features.ids(target).items).toHaveLength(2);
});

it.each(['Escape', 'pointercancel', 'lostpointercapture', 'replace tool', 'disable', 'commit'])(
  'keeps native coordinates isolated during a draft and handles %s',
  async (action) => {
    const map = await mount({}, true);
    const { ref, target } = await locations(map);
    map.addLayer(layer());
    const { send, key, captured } = canvasInput(map);
    map.editing.setTarget(target);
    map.tools.activate('vertex');
    const before = map.features.snapshot(target);
    const move: XY = [2, 3];
    await map.history.clear();
    send('pointerdown', [0, 0]);
    await vi.waitFor(() => expect(map.editing.previewing).toBe(true));
    send('pointermove', move);
    expect(captured.has(1)).toBe(true);
    expect(map.features.bounds(ref('c'))).toEqual([0, 0, 0, 0]);
    expect(map.features.snapshot(target)).toEqual(before);
    expect(map.canUndo()).toBe(false);
    switch (action) {
      case 'Escape':
        key('Escape');
        break;
      case 'pointercancel':
      case 'lostpointercapture':
        send(action, move);
        break;
      case 'replace tool':
        map.tools.activate('select');
        break;
      case 'disable':
        map.tools.disable('vertex');
        break;
      case 'commit': {
        const event = published(map);
        send('pointerup', move);
        await event;
        break;
      }
    }
    send('pointerup', move);
    expect(map.editing.previewing).toBe(false);
    expect(captured.size).toBe(0);
    if (action !== 'commit') {
      expect(map.features.snapshot(target)).toEqual(before);
      expect(map.canUndo()).toBe(false);
      return;
    }
    vi.advanceTimersToNextFrame();
    expect(map.features.bounds(ref('c'))).toEqual([2, 3, 2, 3]);
    expect(map.queryRenderedFeatures(map.project(0, 0), 1)).toHaveLength(0);
    expect(map.queryRenderedFeatures(map.project(...move), 1)).toContainEqual(
      expect.objectContaining({ feature: ref('c') }),
    );
    expect(await map.undoAsync()).toBe(true);
    expect(map.features.bounds(ref('c'))).toEqual([0, 0, 0, 0]);
    expect(await map.redoAsync()).toBe(true);
    expect(map.features.bounds(ref('c'))).toEqual([2, 3, 2, 3]);
  },
);

it('rejects out-of-scope sketch, selection and vertex requests using stable layer identities', async () => {
  const map = await mount({}, true);
  const first = await locations(map, 'first');
  const second = await locations(map, 'second');
  map.addLayer(layer('base', 'first')).addLayer(layer('overlay', 'second'));
  canvasInput(map);
  const opposite = map.editing.nearestVertex(map.project(12, 0));
  if (!opposite) throw new Error('Expected a hit');
  const target = opposite.feature.sourceId === 'first' ? second : first;
  map.editing.setTarget(target.target);
  await expect(map.editing.beginVertex(opposite)).rejects.toMatchObject({
    code: 'TARGET_OUT_OF_SCOPE',
  });
  const owner = map.editing.nearestVertex(map.project(12, 0));
  expect(owner?.feature).toEqual(target.ref('b'));
  await expect(
    map.editing.advanced({
      type: 'moveSelected',
      target: opposite.feature,
      featureIds: ['b'],
      delta: [1, 0],
    }),
  ).rejects.toMatchObject({ code: 'TARGET_OUT_OF_SCOPE' });
  map.selection.set([target.ref('a'), opposite.feature]);
  await expect(map.editing.deleteSelected()).rejects.toMatchObject({ code: 'TARGET_OUT_OF_SCOPE' });
  expect(map.features.ids(first.target).items).toEqual(['a', 'b', 'c']);
  expect(map.features.ids(second.target).items).toEqual(['a', 'b', 'c']);
});
