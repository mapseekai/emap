// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { canvasInput } from '../interaction/canvas-input';
import { mount, layer, locations } from './display-host';

afterEach(() => {
  vi.useRealTimers();
});
async function scene() {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
  const map = await mount({}, true);
  const { ref } = await locations(map);
  map.addLayer(layer());
  const gestures = canvasInput(map);
  return { map, ...gestures, ref };
}
it.each(['pan', 'wheel'])(
  'leaves the second navigation handler independent when disabling %s during exclusive editing',
  async (id) => {
    const { map } = await scene();
    const other = id === 'pan' ? 'wheel' : 'pan';
    expect(map.tools.active()).toBeUndefined();
    expect(map.tools.enabled(id)).toBe(true);
    map.tools.disable(id);
    map.tools.activate('vertex');
    map.tools.activate('draw');
    expect(map.tools.active()).toBe('draw');
    expect(map.tools.enabled(id)).toBe(false);
    expect(map.tools.enabled(other)).toBe(true);
    map.tools.disable('draw');
    expect(map.tools.enabled(id)).toBe(false);
    expect(map.tools.enabled(other)).toBe(true);
    map.tools.enable(id);
    expect(map.tools.enabled(id)).toBe(true);
  },
);
it.each(['draw', 'vertex', 'select'])(
  'deactivates %s before a registered owner consumes any input, then restores it on release',
  async (id) => {
    const { map, click, ref } = await scene();
    const invoke = vi.fn();
    const register = map.tools.register({ id: 'chooser', click: invoke });
    map.tools.activate(id);
    const release = map.tools.acquire('chooser');
    expect(map.tools.enabled(id)).toBe(false);
    click([-12, 0]);
    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke.mock.calls[0][0]).toMatchObject({
      coordinate: [-12, expect.any(Number)],
      pixel: [80, 100],
      hits: [{ feature: ref('a') }],
    });
    expect(map.selection.getAll()).toEqual([]);
    release();
    release();
    expect(map.tools.active()).toBe(id);
    register();
    expect(map.tools.list()).not.toContain('chooser');
  },
);
it.each(['missing', 'duplicate', 'empty', 'throw'] as const)(
  'restores the original exclusive tool with a %s competing registration',
  async (cause) => {
    const { map, ref, click } = await scene();
    map.tools.activate('select');
    const probe = () => {
      if (cause === 'duplicate') return map.tools.register({ id: 'select' });
      if (cause === 'empty') return map.tools.register({ id: ' ' });
      if (cause === 'throw')
        map.tools.register({
          id: 'broken',
          activate() {
            throw Error('blocked');
          },
        });
      map.tools.activate('broken');
    };
    expect(probe).toThrow();
    expect(map.tools.active()).toBe('select');
    click([0, 0]);
    expect(map.selection.getAll()).toEqual([ref('c')]);
  },
);
it.each(['release', 'disable', 'unmount'] as const)(
  'stops event delivery immediately on %s and dispatches camera gestures only to live owners',
  async (mode) => {
    const { map, canvas, click, send } = await scene();
    const cancel = vi.fn(),
      deactivate = vi.fn(),
      pointerMove = vi.fn(),
      callback = vi.fn();
    const release = map.tools.register({
      id: 'preview',
      click: callback,
      cancel,
      deactivate,
      pointerMove,
    });
    map.tools.activate('preview');
    send('pointermove', [0, 0]);
    click([0, 0]);
    expect(callback).toHaveBeenCalledOnce();
    expect(pointerMove).toHaveBeenCalledOnce();
    if (mode === 'release') {
      release();
      release();
    } else if (mode === 'disable') {
      map.tools.disable('preview');
      map.tools.disable('preview');
    } else await map.dispose();
    canvas.dispatchEvent(new MouseEvent('pointermove', { clientX: 220, clientY: 110 }));
    canvas.dispatchEvent(new MouseEvent('click', { clientX: 220, clientY: 110 }));
    expect(callback).toHaveBeenCalledOnce();
    expect(pointerMove).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(deactivate).toHaveBeenCalledOnce();
    if (mode !== 'unmount') {
      const before = map.getCenter();
      send('pointerdown', [0, 0]);
      send('pointermove', [1, 0]);
      send('pointerup', [1, 0]);
      expect(map.getCenter()[0]).toBeCloseTo(before[0] - 1);
    }
  },
);

it.each(['pan enabled', 'pan disabled'])(
  'preserves %s when a gesture is claimed, canceled and returned to the navigation stack',
  async (state) => {
    const { map, send, captured } = await scene();
    if (state === 'pan disabled') map.tools.disable('pan');
    const stop = vi.fn();
    const start = map.getCenter();
    map.tools.register({ id: 'sketch', pointerDown: () => true, cancel: stop });
    map.tools.activate('sketch');
    send('pointerdown', [0, 0], { pointerId: 5 });
    expect(captured.has(5)).toBe(true);
    send('pointermove', [3, 0], { pointerId: 5 });
    map.tools.disable('sketch');
    expect(stop).toHaveBeenCalledOnce();
    expect(captured.size).toBe(0);
    send('pointerup', [3, 0], { pointerId: 5 });
    expect(map.getCenter()).toEqual(start);
    expect(map.tools.enabled('pan')).toBe(state === 'pan enabled');
  },
);

it('detaches a one-shot observer before its callback can activate the next tool or emit a nested event', async () => {
  const { map } = await scene();
  const order: string[] = [];
  const once = vi.fn(() => {
    order.push('once');
    map.tools.activate('vertex');
  });
  map.once('tool', once);
  map.on('tool', ({ active }) => order.push(active ?? 'none'));
  map.tools.activate('select');
  expect(once).toHaveBeenCalledOnce();
  expect(map.tools.active()).toBe('vertex');
  expect(order).toContain('vertex');
  map.tools.disable('vertex');
  expect(once).toHaveBeenCalledOnce();
});
it.each(['once', 'on'] as const)(
  'removes a %s listener by identity and ignores an obsolete unsubscribe after re-registration',
  async (method) => {
    const { map } = await scene();
    const handler = vi.fn();
    const prior = map[method]('move', handler);
    map[method]('move', handler);
    prior();
    prior();
    map.jumpTo({ center: [10, 1], scale: 3 });
    expect(handler).toHaveBeenCalledOnce();
    map.off('move', handler);
    map.jumpTo({ center: [20, 1], scale: 3 });
    expect(handler).toHaveBeenCalledOnce();
    map[method]('move', handler);
    map.off('move', handler);
    map.jumpTo({ center: [25, 4], scale: 3 });
    expect(handler).toHaveBeenCalledOnce();
  },
);

it('captures only top-level rendered hits matching the target display and releases a plugin-owned pointer stream at unload', async () => {
  const { map, ref, click, send } = await scene();
  map.addLayer(layer('duplicate')).setFilter('duplicate', ['==', ['get', 'name'], 'left']);
  vi.advanceTimersToNextFrame();
  const picked = vi.fn(),
    move = vi.fn(),
    end = vi.fn();
  const plugin = map.use(() =>
    map.tools.register({
      id: 'inspect',
      pointerMove: move,
      cancel: end,
      click(event) {
        const match = event.hits.find((hit) => hit.layer.layerId === 'duplicate');
        if (match?.kind === 'vector') picked(match.feature);
      },
    }),
  );
  await plugin.ready;
  map.tools.activate('inspect');
  click([12, 0]);
  expect(picked).not.toHaveBeenCalled();
  click([-12, 0]);
  expect(picked).toHaveBeenCalledWith(ref('a'));
  send('pointermove', [0, 0]);
  expect(move).toHaveBeenCalledOnce();
  await plugin.dispose();
  expect(end).toHaveBeenCalledOnce();
  expect(map.tools.active()).toBeUndefined();
  send('pointermove', [0, 0]);
  click([-12, 0]);
  expect(picked).toHaveBeenCalledOnce();
  expect(move).toHaveBeenCalledOnce();
});

it.each(['Escape', 'Backspace', 'Delete', 'Enter'] as const)(
  'routes %s only to the active instance owning the target canvas',
  async (key) => {
    const a = await scene(),
      b = await scene();
    const owner = (map: typeof a.map) => {
      const cancel = vi.fn(),
        handle = vi.fn(() => true);
      map.tools.register({ id: 'inspect', cancel, key: handle });
      map.tools.activate('inspect');
      return { cancel, handle };
    };
    const first = owner(a.map),
      second = owner(b.map);
    expect(a.key(key)).toBe(true);
    expect(key === 'Escape' ? first.cancel : first.handle).toHaveBeenCalledOnce();
    expect(second.cancel).not.toHaveBeenCalled();
    expect(second.handle).not.toHaveBeenCalled();
    document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    expect(second.cancel).not.toHaveBeenCalled();
    expect(second.handle).not.toHaveBeenCalled();
    await a.map.dispose();
    expect(b.key(key)).toBe(true);
    expect(key === 'Escape' ? second.cancel : second.handle).toHaveBeenCalledOnce();
  },
);

it.each(['sync', 'async'] as const)(
  'reports a %s pointer completion exception without retaining capture or blocking the next claim',
  async (mode) => {
    const { map, send, captured } = await scene();
    const error = new Error('gesture refused');
    const report = vi.fn();
    map.on('error', report);
    const up = vi.fn();
    map.tools.register({
      id: 'reject',
      pointerDown: () => true,
      pointerUp() {
        up();
        if (up.mock.calls.length === 1) {
          if (mode === 'sync') throw error;
          return Promise.reject(error);
        }
      },
    });
    map.tools.activate('reject');
    for (let i = 0; i < 2; i++) {
      send('pointerdown', [0, 0], { pointerId: i });
      expect(captured.has(i)).toBe(true);
      send('pointerup', [0, 0], { pointerId: i });
      expect(captured.size).toBe(0);
      await Promise.resolve();
    }
    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith({ type: 'error', error });
    expect(up).toHaveBeenCalledTimes(2);
  },
);
