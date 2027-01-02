// @vitest-environment jsdom
import { it, expect, vi } from 'vitest';
import { mount, locations, layer } from '../sdk/display-host';
import { canvasInput } from './canvas-input';
import type { XY } from '@mapseekai/emap';
import { selectionPlugin } from '../../../src/runtime/presets/editor';

it.each(['box', 'lasso'])(
  'selects distinct visible data rows by %s, then releases the gesture for panning',
  async (mode) => {
    const map = await mount({}, true);
    const { ref } = await locations(map);
    map.addLayer(layer('a')).addLayer(layer('b'));
    const { send, captured } = canvasInput(map);
    const move = vi.fn(),
      selection = vi.fn();
    map.on('move', move);
    map.on('selection', selection);
    const release = map.tools.acquire(mode);
    const options = { shiftKey: true };
    send('pointerdown', [-14, 2], options);
    send('pointermove', [-10, 2], options);
    send('pointermove', [-10, -2], options);
    send('pointermove', [-14, -2], options);
    expect(map.selection.getAll()).toEqual([]);
    send('pointerup', mode === 'box' ? [-10, -2] : [-14, 2], options);
    expect(map.selection.getAll()).toEqual([ref('a')]);
    expect(captured.size).toBe(0);
    expect(move).not.toHaveBeenCalled();
    expect(selection).toHaveBeenCalledOnce();
    send('pointerdown', [0, 1]);
    send('pointermove', [2, 2]);
    send('pointerup', [2, 2]);
    expect(move).toHaveBeenCalled();
    expect(map.selection.getAll()).toEqual([ref('a')]);
    release();
    expect(map.tools.active()).toBeUndefined();
  },
);

it('clips by exact paths and holes, including a ring enclosing the whole selection', async () => {
  const map = await mount({}, true);
  const polygon = (min: number, max: number) => [
    [min, min],
    [min, max],
    [max, max],
    [max, min],
    [min, min],
  ];
  await map.addSource('parcels', {
    type: 'vector',
    data: {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          id: 'donut',
          properties: {},
          geometry: { type: 'Polygon', coordinates: [polygon(-8, 8), polygon(-2, 2).toReversed()] },
        },
        {
          type: 'Feature',
          id: 'shelter',
          properties: {},
          geometry: { type: 'Polygon', coordinates: [polygon(-9, 9)] },
        },
      ],
    },
  });
  await map.addSource('roads', {
    type: 'vector',
    data: {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          id: 'crossing',
          properties: {},
          geometry: {
            type: 'LineString',
            coordinates: [
              [-6, 0],
              [6, 0],
            ],
          },
        },
        {
          type: 'Feature',
          id: 'miss',
          properties: {},
          geometry: {
            type: 'LineString',
            coordinates: [
              [-7, 0],
              [0, 7],
              [7, 0],
            ],
          },
        },
      ],
    },
  });
  map.addLayer({ id: 'districts', type: 'fill', source: 'parcels' });
  map.addLayer({ id: 'links', type: 'line', source: 'roads' });
  const { send } = canvasInput(map);
  map.tools.activate('box');
  const from: XY = [-1, -1];
  send('pointerdown', from, { shiftKey: true });
  send('pointermove', [1, 1]);
  send('pointerup', [1, 1]);
  expect(
    map.selection
      .getAll()
      .map((ref) => ref.featureId)
      .sort(),
  ).toEqual(['crossing', 'shelter']);
});

it('uses a concave lasso, respects a display filter, and preserves the last completed set on cancel or tool switch', async () => {
  const map = await mount({}, true);
  const { ref } = await locations(map);
  map.addLayer({ ...layer(), filter: ['!=', ['get', 'name'], 'left'] });
  const { send, key } = canvasInput(map);
  map.tools.activate('lasso');
  const path: XY[] = [
    [-15, -3],
    [15, -3],
    [15, 3],
    [8, 3],
    [8, -1],
    [-8, -1],
    [-8, 3],
    [-15, 3],
  ];
  send('pointerdown', path[0], { shiftKey: true });
  for (const vertex of path.slice(1)) send('pointermove', vertex);
  send('pointerup', path[0]);
  expect(map.selection.getAll()).toEqual([ref('b')]);
  send('pointerdown', [0, 0], { shiftKey: true });
  send('pointermove', [12, 6]);
  key('Escape');
  send('pointerup', [12, 6]);
  expect(map.selection.getAll()).toEqual([ref('b')]);
  send('pointerdown', [-2, -2], { shiftKey: true });
  map.tools.activate('box');
  send('pointerup', [2, 2]);
  expect(map.selection.getAll()).toEqual([ref('b')]);
  send('pointerdown', [-2, -2], { shiftKey: true });
  send('pointerup', [2, 2]);
  expect(map.selection.getAll()).toEqual([ref('c')]);
});

it('chooses add or toggle at gesture start and toggles a row displayed twice only once', async () => {
  const map = await mount({}, true);
  const { ref } = await locations(map);
  map.addLayer(layer('a')).addLayer(layer('b'));
  const { send } = canvasInput(map);
  map.tools.activate('box');
  map.selection.set([ref('b')]);
  const box = (modifiers: MouseEventInit) => {
    send('pointerdown', [-14, 3], { shiftKey: true, ...modifiers });
    send('pointerup', [-9, -3]);
  };
  box({ ctrlKey: true });
  expect(map.selection.getAll()).toEqual([ref('b'), ref('a')]);
  box({ altKey: true });
  expect(map.selection.getAll()).toEqual([ref('b')]);
  box({ metaKey: true });
  expect(map.selection.getAll()).toEqual([ref('b'), ref('a')]);
});

it('retains a selected row inside the lasso bounds but outside the actual concave toggle area', async () => {
  const map = await mount({}, true);
  const { ref } = await locations(map);
  map.addLayer(layer());
  const { send } = canvasInput(map);
  map.tools.activate('lasso');
  map.selection.set([ref('c')]);
  const path: XY[] = [
    [-15, -3],
    [15, -3],
    [15, 3],
    [8, 3],
    [8, -1],
    [-8, -1],
    [-8, 3],
    [-15, 3],
  ];
  send('pointerdown', path[0], { shiftKey: true, altKey: true });
  for (const point of path.slice(1)) send('pointermove', point);
  send('pointerup', path[0]);
  expect(map.selection.getAll()).toHaveLength(3);
  expect(map.selection.getAll()).toEqual(expect.arrayContaining([ref('a'), ref('b'), ref('c')]));
});

it('installs box and lasso on demand in a viewer and removes the in-progress overlay with its plugin', async () => {
  const map = await mount();
  expect(map.tools.list()).toEqual(['pan', 'wheel']);
  const { send, captured } = canvasInput(map);
  const before = map.getContainer().querySelectorAll('canvas').length;
  const owner = map.use(selectionPlugin);
  await owner.ready;
  expect(map.tools.list()).toEqual(expect.arrayContaining(['box', 'lasso', 'select']));
  expect(map.tools.list()).not.toContain('draw');
  map.tools.activate('box');
  send('pointerdown', [-9, -1], { shiftKey: true });
  send('pointermove', [9, 1]);
  expect(captured.size).toBe(1);
  expect(map.getContainer().querySelectorAll('canvas')).toHaveLength(before + 1);
  await owner.dispose();
  expect(captured.size).toBe(0);
  expect(map.getContainer().querySelectorAll('canvas')).toHaveLength(before);
  expect(map.tools.list()).toEqual(['pan', 'wheel']);
  expect(map.services.has('selection')).toBe(false);
  expect(map.tools.enabled('pan')).toBe(true);
});
