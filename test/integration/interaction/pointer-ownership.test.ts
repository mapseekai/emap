// @vitest-environment jsdom
import { it, expect, vi } from 'vitest';
import { mount, locations, layer } from '../sdk/display-host';
import { canvasInput } from './canvas-input';
import type { ToolEvent, FeatureRef } from '@mapseekai/emap';

it('reads the canvas layout only for moves routed to a tool or the captured gesture', async () => {
  const map = await mount();
  const { canvas, send } = canvasInput(map);
  const measure = vi.spyOn(canvas, 'getBoundingClientRect');
  send('pointermove', [0, 0]);
  expect(measure).not.toHaveBeenCalled();
  const move = vi.fn();
  map.tools.register({ id: 'track', pointerMove: move, pointerDown: () => true });
  map.tools.activate('track');
  send('pointermove', [2, 1]);
  expect(move).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ coordinate: [2, 1] }));
  send('pointerdown', [2, 1]);
  measure.mockClear();
  send('pointermove', [3, 0], { pointerId: 2 });
  expect(move).toHaveBeenCalledOnce();
  expect(measure).not.toHaveBeenCalled();
  send('pointermove', [4, 1]);
  expect(move).toHaveBeenLastCalledWith(expect.objectContaining({ coordinate: [4, 1] }));
  expect(measure).toHaveBeenCalledOnce();
  send('pointerup', [4, 1]);
});

it('deduplicates display copies and shift-toggles picks without publishing a data edit', async () => {
  const map = await mount({}, true);
  const { ref } = await locations(map);
  map.addLayer(layer('base')).addLayer(layer('copy'));
  const { click } = canvasInput(map);
  map.tools.activate('select');
  const changed = vi.fn();
  map.on('commit', changed);
  expect(map.queryRenderedFeatures(map.project(-12, 0))).toHaveLength(2);
  click([-12, 0]);
  expect(map.selection.getAll()).toEqual([ref('a')]);
  click([12, 0], { shiftKey: true });
  expect(map.selection.getAll()).toEqual([ref('a'), ref('b')]);
  click([-12, 0], { shiftKey: true, altKey: true });
  expect(map.selection.getAll()).toEqual([ref('b')]);
  click([0, 5], { shiftKey: true });
  expect(map.selection.getAll()).toEqual([ref('b')]);
  map.setLayerVisibility('base', false);
  map.setLayerVisibility('copy', false);
  vi.advanceTimersToNextFrame();
  click([12, 0]);
  expect(map.selection.getAll()).toEqual([]);
  expect(changed).not.toHaveBeenCalled();
});

it('keeps numeric and string feature IDs distinct across sources and isolates selection listeners', async () => {
  const map = await mount({}, true);
  const references: FeatureRef[] = [];
  for (const id of ['one', 'two']) {
    await map.addSource(id, {
      type: 'vector',
      data: {
        type: 'FeatureCollection',
        features: [7, '7'].map((featureId) => ({
          type: 'Feature',
          id: featureId,
          properties: {},
          geometry: { type: 'Point', coordinates: [1, 2] },
        })),
      },
    });
    const native = map.getSource(id)?.getLayers()[0];
    if (!native) throw new Error('No point layer');
    for (const featureId of [7, '7'])
      references.push({ sourceId: id, dataLayerId: native.id, featureId });
  }
  const listener = vi.fn();
  const off = map.on('selection', listener);
  map.selection.set([...references, ...references]);
  expect(map.selection.getAll()).toEqual(references);
  expect(listener).toHaveBeenCalledExactlyOnceWith(references);
  map.selection.set(references);
  off();
  map.selection.clear();
  expect(listener).toHaveBeenCalledOnce();
  expect(map.selection.getAll()).toEqual([]);
});

it('projects pointer pixels through CSS scaling, forwards modifiers, and picks only the uppermost visible feature first', async () => {
  const map = await mount({}, true);
  const { ref } = await locations(map);
  map.addLayer(layer('lower')).addLayer(layer('upper'));
  const { canvas } = canvasInput(map);
  canvas.getBoundingClientRect = () => new DOMRect(20, 10, 200, 100);
  const clicked = vi.fn<(event: ToolEvent) => void>();
  const twice = vi.fn();
  map.tools.register({ id: 'identify', click: clicked, doubleClick: twice });
  map.tools.activate('identify');
  canvas.dispatchEvent(
    new MouseEvent('click', { clientX: 180, clientY: 60, altKey: true, shiftKey: true }),
  );
  const [event] = clicked.mock.calls[0];
  expect(event).toMatchObject({
    coordinate: [12, expect.closeTo(0)],
    pixel: [320, 100],
    altKey: true,
    shiftKey: true,
    button: 0,
  });
  expect(event.hits).toMatchObject([
    { feature: ref('b'), layer: { layerId: 'upper' } },
    { feature: ref('b'), layer: { layerId: 'lower' } },
  ]);
  canvas.dispatchEvent(new MouseEvent('dblclick', { clientX: 180, clientY: 60 }));
  expect(twice).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ coordinate: [12, expect.closeTo(0)] }),
  );
  await map.dispose();
  canvas.dispatchEvent(new MouseEvent('click'));
  expect(clicked).toHaveBeenCalledOnce();
});

it.each(['box', 'lasso'])(
  'releases %s before dispatching to the next exclusive selection tool',
  async (first) => {
    const map = await mount();
    const { send, captured } = canvasInput(map);
    const calls: string[] = [];
    const second = first === 'box' ? 'lasso' : 'box';
    const unregister = map.tools.register(
      Object.freeze({
        id: first,
        activate() {
          calls.push('start');
        },
        cancel() {
          calls.push('cancel');
        },
        deactivate() {
          calls.push('stop');
        },
        pointerDown: () => true,
        pointerUp() {
          calls.push('stale');
        },
      }),
    );
    map.tools.register({
      id: second,
      activate() {
        calls.push('replacement');
      },
      click() {
        calls.push('pick');
      },
    });
    map.tools.activate(first);
    map.tools.activate(first);
    send('pointerdown', [1, 1]);
    expect(captured.has(1)).toBe(true);
    map.tools.activate(second);
    expect(captured.size).toBe(0);
    send('pointerup', [2, 2]);
    send('click', [2, 2]);
    expect(calls).toEqual(['start', 'cancel', 'stop', 'replacement']);
    unregister();
    expect(map.tools.active()).toBe(second);
    expect(map.tools.enabled('pan')).toBe(true);
    expect(map.tools.enabled('wheel')).toBe(true);
    send('pointerdown', [1, 1]);
    send('pointerup', [1, 1]);
    send('click', [1, 1]);
    expect(calls.at(-1)).toBe('pick');
  },
);

it('reports failed capture, resets the draft and accepts the next owning pointer', async () => {
  const map = await mount();
  const { canvas, send, captured } = canvasInput(map);
  const cancel = vi.fn();
  const release = vi.fn();
  const failures = vi.fn();
  map.on('error', failures);
  map.tools.register({ id: 'drag', pointerDown: () => true, pointerUp: release, cancel });
  map.tools.activate('drag');
  const lost = new Error('Pointer already left the canvas');
  vi.spyOn(canvas, 'setPointerCapture').mockImplementationOnce(() => {
    throw lost;
  });
  send('pointerdown', [1, 2]);
  expect(cancel).toHaveBeenCalledOnce();
  expect(failures).toHaveBeenCalledExactlyOnceWith({ error: lost, type: 'error' });
  send('pointerup', [1, 2]);
  expect(release).not.toHaveBeenCalled();
  send('pointerdown', [0, 0], { pointerId: 17 });
  expect(captured.has(17)).toBe(true);
  send('pointerup', [1, 1], { pointerId: 17 });
  expect(release).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ coordinate: [1, 1] }));
  expect(captured.size).toBe(0);
});

it.each([0, 1, 2])('keeps the wheel anchor and normalizes delta mode %i', async (deltaMode) => {
  const map = await mount();
  const { canvas } = canvasInput(map);
  const anchor = map.unproject(110, 60);
  const wheel = new WheelEvent('wheel', {
    deltaY: -[16, 1, 0.08][deltaMode],
    deltaMode,
    clientX: 130,
    clientY: 70,
    cancelable: true,
  });
  canvas.dispatchEvent(wheel);
  expect(wheel.defaultPrevented).toBe(true);
  expect(map.getCamera().scale).toBeCloseTo(10 * Math.exp(0.032));
  expect(map.unproject(110, 60)[0]).toBeCloseTo(anchor[0]);
  expect(map.unproject(110, 60)[1]).toBeCloseTo(anchor[1]);
  map.tools.disable('wheel');
  const before = map.getCamera();
  const disabled = new WheelEvent('wheel', { deltaY: 40, cancelable: true });
  canvas.dispatchEvent(disabled);
  expect(disabled.defaultPrevented).toBe(false);
  expect(map.getCamera()).toEqual(before);
});

it('releases nested tool leases in either order, leaving independent navigation and newer owners alone', async () => {
  const map = await mount({}, true);
  const other = await mount({}, true);
  map.tools.activate('select');
  map.tools.disable('pan');
  const endDraw = map.tools.acquire('draw');
  const endVertex = map.tools.acquire('vertex');
  endDraw();
  expect(map.tools.active()).toBe('vertex');
  endVertex();
  endVertex();
  expect(map.tools.active()).toBe('select');
  expect(map.tools.enabled('pan')).toBe(false);
  expect(map.tools.enabled('wheel')).toBe(true);
  expect(other.tools.enabled('pan')).toBe(true);
  expect(other.tools.active()).toBeUndefined();
  const a = map.tools.acquire('draw');
  const b = map.tools.acquire('draw');
  a();
  expect(map.tools.active()).toBe('draw');
  b();
  expect(map.tools.active()).toBe('select');
  const late = map.tools.acquire('draw');
  map.tools.activate('vertex');
  map.tools.activate('draw');
  late();
  expect(map.tools.active()).toBe('draw');
  const remove = map.tools.register({ id: 'borrowed' });
  const stale = map.tools.acquire('borrowed');
  remove();
  map.tools.register({ id: 'borrowed' });
  map.tools.activate('borrowed');
  stale();
  expect(map.tools.active()).toBe('borrowed');
});

it('lets only the most recent navigation borrower restore a disabled setting', async () => {
  const map = await mount();
  map.tools.disable('pan');
  const first = map.tools.acquire('pan');
  const second = map.tools.acquire('pan');
  expect(map.tools.enabled('pan')).toBe(true);
  first();
  expect(map.tools.enabled('pan')).toBe(true);
  second();
  expect(map.tools.enabled('pan')).toBe(false);
  const wheel = map.tools.acquire('wheel');
  wheel();
  expect(map.tools.enabled('wheel')).toBe(true);
});

it('skips a suspended owner when its provider was replaced under the same id', async () => {
  const map = await mount({}, true);
  map.tools.activate('select');
  const remove = map.tools.register({ id: 'temporary' });
  const earlier = map.tools.acquire('temporary');
  const later = map.tools.acquire('draw');
  remove();
  map.tools.register({ id: 'temporary' });
  later();
  expect(map.tools.active()).toBe('select');
  earlier();
  expect(map.tools.active()).toBe('select');
});

it('delivers live layer-scoped hits for hover and click until the tool is released', async () => {
  const map = await mount({}, true);
  const { ref } = await locations(map);
  map.addLayer(layer('back')).addLayer(layer('front'));
  const { send, click } = canvasInput(map);
  const hovered = vi.fn();
  const picked = vi.fn();
  const onlyFront = ({ hits }: ToolEvent) =>
    hits.flatMap((hit) =>
      hit.kind === 'vector' && hit.layer.layerId === 'front' ? [hit.feature] : [],
    );
  const unregister = map.tools.register({
    id: 'inspect',
    pointerMove: (event) => {
      hovered(onlyFront(event));
    },
    click: (event) => {
      picked(onlyFront(event));
    },
  });
  map.tools.activate('inspect');
  send('pointermove', [-12, 0]);
  send('pointermove', [12, 0]);
  send('pointermove', [0, 4]);
  expect(hovered.mock.calls).toEqual([[[ref('a')]], [[ref('b')]], [[]]]);
  click([12, 0]);
  expect(picked).toHaveBeenCalledExactlyOnceWith([ref('b')]);
  map.setLayerVisibility('front', false);
  vi.advanceTimersToNextFrame();
  click([12, 0]);
  expect(picked).toHaveBeenLastCalledWith([]);
  unregister();
  click([12, 0]);
  send('pointermove', [-12, 0]);
  expect(picked).toHaveBeenCalledTimes(2);
  expect(hovered).toHaveBeenCalledTimes(3);
  expect(map.selection.getAll()).toEqual([]);
});

it('retains the prior lease when an attempted replacement cannot activate', async () => {
  const map = await mount({}, true);
  map.tools.activate('select');
  const release = map.tools.acquire('vertex');
  map.tools.register({
    id: 'broken',
    activate() {
      throw new Error('activation failed');
    },
  });
  expect(() => map.tools.acquire('broken')).toThrow('activation failed');
  expect(map.tools.active()).toBe('vertex');
  release();
  expect(map.tools.active()).toBe('select');
});
