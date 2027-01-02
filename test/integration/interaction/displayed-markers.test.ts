// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { mount, layer, point } from '../sdk/display-host';
import { canvasInput } from './canvas-input';

it.each([
  ['square', 18, 18, 1],
  ['triangle', 0, 15, 0],
  ['triangle-down', 0, -15, 0],
  ['cross', 10, 10, 0],
  ['circle', 18, 18, 0],
] as const)('tests the painted %s outline in CSS pixels', async (shape, dx, dy, hits) => {
  const map = await mount({ pixelRatio: 2 });
  await map.addSource('cities', { type: 'vector', data: point() });
  map.addLayer({ ...layer(), paint: { 'circle-radius': 20, 'circle-shape': shape } });
  canvasInput(map);
  const [x, y] = map.project(0, 0);
  expect(map.queryRenderedFeatures([x + dx, y + dy], 0)).toHaveLength(hits);
});

it('finds the hollow square edge of a farther component and respects pixel tolerance', async () => {
  const map = await mount();
  await map.addSource('cities', {
    type: 'vector',
    data: {
      type: 'MultiPoint',
      coordinates: [
        [0, 0],
        [2, 2],
      ],
    },
  });
  map.addLayer({
    ...layer(),
    paint: {
      'circle-radius': 20,
      'circle-shape': 'square',
      'circle-fill': false,
      'circle-stroke-width': 4,
    },
  });
  canvasInput(map);
  const [x, y] = map.project(0, 0);
  expect(map.queryRenderedFeatures([x, y], 0)).toMatchObject([{ vertex: { pointIndex: 1 } }]);
  expect(map.queryRenderedFeatures([x - 23, y], 0)).toEqual([]);
  expect(map.queryRenderedFeatures([x - 23, y], 2)).toHaveLength(1);
});

it.each(['opacity', 'transparent', 'lod', 'visible'])(
  'restricts snap and box selection to displayed vertices with %s',
  async (mode) => {
    const map = await mount({}, true);
    await map.addSource('cities', {
      type: 'vector',
      data: {
        type: 'MultiPoint',
        coordinates: [
          [1, 0],
          [3, 0],
        ],
      },
    });
    map.addLayer({
      ...layer(),
      pointLod: mode === 'lod' ? { cellSize: 50 } : false,
      paint: {
        'circle-opacity': mode === 'opacity' ? 0 : 1,
        'circle-color': mode === 'transparent' ? '#12345600' : '#123456',
      },
    });
    const { send } = canvasInput(map);
    const pixel = map.project(3, 0);
    const count = mode === 'visible' ? 1 : 0;
    expect(map.queryRenderedFeatures(pixel, 0)).toHaveLength(count);
    map.editing.setSnapping({ pixels: 5 });
    expect(Boolean(map.editing.snap(pixel))).toBe(Boolean(count));
    map.tools.activate('box');
    send('pointerdown', [2.5, 1], { shiftKey: true });
    send('pointerup', [3.5, -1], { shiftKey: true });
    expect(map.selection.getAll()).toHaveLength(count);
  },
);
