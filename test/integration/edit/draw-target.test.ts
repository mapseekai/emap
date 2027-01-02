// @vitest-environment jsdom
import { beforeEach, afterEach, it, vi, expect } from 'vitest';
import { mount } from '../sdk/display-host';
import { canvasInput } from '../interaction/canvas-input';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
});
afterEach(() => {
  vi.useRealTimers();
});

it.each(['unknown', 'removed', 'wrong owner', 'name shadow'])(
  'does not bind a %s layer when drawing, then recovers on a valid target',
  async (condition) => {
    const map = await mount({}, true);
    const data = {
      type: 'Feature',
      geometry: {
        type: 'LineString',
        coordinates: [
          [-5, 0],
          [-5, 1],
        ],
      },
      properties: { label: 'existing' },
    };
    await map.addSources(
      ['roads', 'rails'].map((id) => ({ id, type: 'vector' as const, name: 'Networks', data })),
    );
    const target = (sourceId: string) => ({
      sourceId,
      dataLayerId: map.getSource(sourceId)!.getLayers()[0].id,
    });
    const original = target('roads'),
      valid = target('rails');
    if (condition === 'removed') {
      await map.history.clear();
      await map.removeSource('roads');
      await map.addSource('roads', { type: 'vector', data });
    }
    const stale =
      condition === 'unknown'
        ? 'missing'
        : condition === 'wrong owner'
          ? valid.dataLayerId
          : condition === 'name shadow'
            ? 'Networks'
            : original.dataLayerId;
    const { click, key } = canvasInput(map);
    await map.history.clear();
    const commit = vi.fn();
    map.on('commit', commit);
    expect(() => map.editing.setTarget({ sourceId: 'roads', dataLayerId: stale })).toThrow();
    expect(map.editing.getTarget()).toBeUndefined();
    expect(map.features.describe(target('roads')).count).toBe(1);
    expect(map.features.describe(valid).count).toBe(1);
    expect(map.history.canUndo()).toBe(false);
    expect(commit).not.toHaveBeenCalled();
    map.editing.setTarget(valid, { label: 'new' });
    map.tools.activate('draw');
    expect(map.editing.getTarget()).toEqual(valid);

    const event = Promise.withResolvers<void>();
    map.once('commit', () => event.resolve());
    map.once('error', ({ error }) => event.reject(error));
    click([0, 0]);
    click([3, 3]);
    key('Enter');
    await event.promise;
    expect(map.features.describe(valid).count).toBe(2);
    expect(map.features.describe(target('roads')).count).toBe(1);
    expect(commit).toHaveBeenCalledOnce();
    expect(await map.undoAsync()).toBe(true);
    expect(map.features.describe(valid).count).toBe(1);
  },
);
