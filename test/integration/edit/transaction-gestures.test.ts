// @vitest-environment jsdom
import { it, vi, beforeEach, afterEach, expect } from 'vitest';
import { mount, locations, layer } from '../sdk/display-host';
import { canvasInput } from '../interaction/canvas-input';
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
});
afterEach(() => {
  vi.useRealTimers();
});

it.each(['undo', 'redo', 'commit', 'dispose target'])(
  'retires an active vertex preview on %s without replaying a late pointer release',
  async (action) => {
    const map = await mount({}, true);
    const { ref, target } = await locations(map);
    map.addLayer(layer());
    const { send } = canvasInput(map);
    map.editing.setTarget(target);
    map.tools.activate('vertex');
    await map.history.clear();
    await map.attributes.update(ref('c'), { name: 'changed' });
    if (action === 'redo') await map.undoAsync();
    const commit = vi.fn();
    map.on('commit', commit);
    vi.advanceTimersToNextFrame();
    send('pointerdown', [0, 0]);
    await vi.waitFor(() => expect(map.editing.previewing).toBe(true));
    send('pointermove', [2, 3]);
    expect(map.features.bounds(ref('c'))).toEqual([0, 0, 0, 0]);
    switch (action) {
      case 'undo':
        await map.undoAsync();
        break;
      case 'redo':
        await map.redoAsync();
        break;
      case 'commit':
        await map.mutation.transaction(async (tx) => {
          await tx.stage({ type: 'layer.rename', target, name: 'Renamed' });
          expect(map.features.bounds(ref('c'))).toEqual([0, 0, 0, 0]);
        });
        break;
      case 'dispose target':
        map.editing.setTarget(undefined);
        break;
    }
    expect(map.editing.previewing).toBe(false);
    send('pointerup', [2, 3]);
    vi.advanceTimersToNextFrame();
    expect(map.features.bounds(ref('c'))).toEqual([0, 0, 0, 0]);
    expect(map.getProperties(ref('c')).name).toBe(action === 'undo' ? 'middle' : 'changed');
    expect(commit).toHaveBeenCalledTimes(action === 'dispose target' ? 0 : 1);
  },
);

it('discards a paused draw on source revision change and blocks trailing keyboard input', async () => {
  const map = await mount({}, true);
  const { ref, target } = await locations(map);
  map.addLayer(layer());
  const { click, key } = canvasInput(map);
  map.editing.setTarget(target);
  map.tools.activate('draw');
  await map.history.clear();
  const commit = vi.fn();
  map.on('commit', commit);
  await map.addSource('line', {
    type: 'vector',
    data: {
      type: 'LineString',
      coordinates: [
        [-5, -5],
        [0, -5],
      ],
    },
  });
  const line = { sourceId: 'line', dataLayerId: map.getSource('line')!.getLayers()[0].id };
  map.editing.setTarget(line);
  click([2, 0]);
  click([3, 1]);
  expect(map.editing.previewing).toBe(true);
  await map.attributes.update(ref('b'), { name: 'published' });
  expect(map.editing.previewing).toBe(false);
  key('Enter');
  expect(map.features.describe(line).count).toBe(1);
  expect(commit).toHaveBeenCalledTimes(2);
});
