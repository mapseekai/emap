// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { ScaleControl } from '../../../src/ui/map-controls';
import { host, mount, nextFrame, locations, layer, hits } from './display-host';
import { CRSDefinitions } from '../../../src';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('coalesces layout and DPR changes into one frame and retires the media query on dispose', async () => {
  const root = host();
  const disconnect = vi.fn();
  let notify!: () => void;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        notify = callback;
      }
      observe() {}
      disconnect = disconnect;
    },
  );
  const queries: EventTarget[] = [];
  const watch = vi.fn(() => {
    const query = new EventTarget();
    queries.push(query);
    return query;
  });
  vi.stubGlobal('matchMedia', watch);
  vi.stubGlobal('devicePixelRatio', 1);
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
  const map = await mount({ container: root.container, autoResize: true });
  await vi.advanceTimersByTimeAsync(17);
  const rendered = vi.fn();
  const resize = vi.fn();
  map.on('resize', resize);
  map.on('render', rendered);
  const camera = map.getCamera();
  root.measure(500, 240);
  notify();
  root.measure(600, 260);
  notify();
  expect(resize).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(17);
  expect(resize).toHaveBeenCalledOnce();
  expect(rendered).toHaveBeenCalledOnce();
  const canvas = root.container.querySelector('canvas')!;
  expect(canvas.width).toBe(600);
  vi.stubGlobal('devicePixelRatio', 2);
  queries[0].dispatchEvent(new Event('change'));
  window.dispatchEvent(new Event('resize'));
  await vi.advanceTimersByTimeAsync(17);
  expect(rendered).toHaveBeenCalledTimes(2);
  expect(resize).toHaveBeenCalledTimes(2);
  expect(canvas.width).toBe(1200);
  expect(canvas.height).toBe(520);
  expect(map.getCamera()).toEqual(camera);
  expect(watch).toHaveBeenLastCalledWith('(resolution: 2dppx)');
  notify();
  await map.dispose();
  queries.at(-1)!.dispatchEvent(new Event('change'));
  await vi.advanceTimersByTimeAsync(17);
  expect(disconnect).toHaveBeenCalledOnce();
  expect(rendered).toHaveBeenCalledTimes(2);
  expect(watch).toHaveBeenCalledTimes(2);
});

it('synchronizes a changed device scale on the next frame even when the window skipped its media notification', async () => {
  vi.stubGlobal('devicePixelRatio', 1);
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
  const root = host();
  const map = await mount({ container: root.container, autoResize: true });
  await vi.advanceTimersByTimeAsync(17);
  const resize = vi.fn();
  const rendered = vi.fn();
  map.on('resize', resize);
  map.on('render', rendered);
  vi.stubGlobal('devicePixelRatio', 1.25);
  map.jumpTo({ center: [1, 2], scale: 5 });
  await vi.advanceTimersByTimeAsync(34);
  expect(resize).toHaveBeenCalledOnce();
  expect(rendered).toHaveBeenCalledOnce();
  expect(root.container.querySelector('canvas')!.width).toBe(500);
  expect(map.getCenter()).toEqual([1, 2]);
  await map.dispose();
});

it('sets the projected center in CSS pixels and round-trips world coordinates independently of device scale', async () => {
  const map = await mount({ pixelRatio: 2 });
  const move = vi.fn();
  const release = map.on('move', move);
  const state = { center: [10, 20] as [number, number], scale: 3 };
  expect(map.jumpTo(state, 'from-other-view')).toBe(map);
  expect(map.getCamera()).toEqual(state);
  expect(map.project(10, 20)).toEqual([200, 100]);
  expect(map.project(12, 21)).toEqual([206, 97]);
  expect(map.unproject(206, 97)).toEqual([12, 21]);
  expect(move).toHaveBeenCalledOnce();
  expect(move).toHaveBeenCalledWith(
    expect.objectContaining({ token: 'from-other-view', camera: state }),
  );
  const copy = map.getCamera();
  copy.center[0] = 0;
  state.center[1] = 0;
  expect(map.getCenter()).toEqual([10, 20]);
  release();
  map.jumpTo({ center: [10, 11], scale: 4 });
  expect(move).toHaveBeenCalledOnce();
});

it.each([
  [0, 0, 0, 1],
  [5, 4, 1, 1],
  [1, 2, 3, NaN],
] as const)(
  'rejects a non-displayable extent %j without changing the view',
  async (x0, y0, x1, y1) => {
    const map = await mount();
    const before = map.getCamera();
    const moved = vi.fn();
    map.on('move', moved);
    expect(() => map.setExtent([x0, y0, x1, y1])).toThrow();
    expect(map.getCamera()).toEqual(before);
    expect(moved).not.toHaveBeenCalled();
  },
);

it.each([
  [0, 0, 0, 0],
  [1, 5, 1, 9],
  [-1, 0, 1, 0],
  [-2, -1, 2, 1],
] as const)('fits an extent even when one or both spans collapse', async (x0, y0, x1, y1) => {
  const map = await mount();
  expect(map.fitBounds([x0, y0, x1, y1])).toBe(map);
  expect(map.getCenter()[0]).toBeCloseTo((x0 + x1) / 2, 8);
  expect(map.getCenter()[1]).toBeCloseTo((y0 + y1) / 2, 8);
  expect(map.getCamera().scale).toBeGreaterThan(0);
  const [left, bottom, right, top] = map.getExtent();
  expect(left).toBeLessThanOrEqual(x0);
  expect(right).toBeGreaterThanOrEqual(x1);
  expect(bottom).toBeLessThanOrEqual(y0);
  expect(top).toBeGreaterThanOrEqual(y1);
});

it('holds a zero-sized map until layout and preserves a later explicit view on resize', async () => {
  const root = host(0, 0);
  const map = await mount({ container: root.container, extent: [0, 0, 100, 50] });
  const resize = vi.fn();
  map.on('resize', resize);
  root.measure(400, 200);
  expect(map.resize()).toBe(map);
  expect(map.getCenter()).toEqual([50, 25]);
  expect(map.project(50, 25)).toEqual([200, 100]);
  const scale = map.getCamera().scale;
  map.resize();
  expect(resize).toHaveBeenCalledOnce();
  root.measure(800, 400);
  map.resize();
  expect(map.getCenter()).toEqual([50, 25]);
  expect(map.getCamera().scale).toBe(scale);
  expect(resize).toHaveBeenLastCalledWith(expect.objectContaining({ width: 800, height: 400 }));
  expect(map.project(50, 25)).toEqual([400, 200]);
});

it('resets an empty project to the same initial viewport, LOD and picks as a data-first map', async () => {
  const extent: [number, number, number, number] = [-16, -8, 16, 8];
  const empty = await mount({ extent: [-180, -90, 180, 90] });
  const direct = await mount({ extent });
  for (const map of [empty, direct]) {
    await locations(map);
    map.addLayer({ ...layer(), pointLod: { cellSize: 40 } });
  }
  empty.setInitialExtent(extent);
  for (const factor of [1, 0.1, 2]) {
    for (const map of [empty, direct]) {
      map.resetView();
      map.jumpTo({ ...map.getCamera(), scale: map.getCamera().scale * factor });
      await nextFrame(map);
    }
    expect(empty.getExtent()).toEqual(direct.getExtent());
    expect(empty.getZoom()).toBe(direct.getZoom());
    const { candidates, submitted } = direct.rendering.stats().pointLod;
    expect(candidates).toBeGreaterThan(0);
    expect(empty.rendering.stats().pointLod).toMatchObject({ candidates, submitted });
    const picked = (map: typeof empty) =>
      hits(map).map(({ id, ref }) => [id, ref.sourceId, ref.featureId]);
    expect(picked(empty)).toEqual(picked(direct));
  }
  const previous = empty.getCamera();
  await locations(empty, 'second');
  empty.addLayer(layer('copy', 'second'));
  await nextFrame(empty);
  expect(empty.getCamera()).toEqual(previous);
  await empty.setDisplayCRS('EPSG:3857');
  empty.setInitialExtent([100000, 100000, 300000, 200000]);
  empty.jumpTo({ center: [0, 0], scale: 1 }).resetView();
  expect(empty.getCenter()).toEqual([200000, 150000]);
});

it('restores the latest home bounds when reset interrupts animated navigation', async () => {
  const map = await mount();
  vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  const changed = vi.fn();
  map.on('move', changed);
  map.setInitialExtent([-10, -5, 10, 5]);
  const home = map.getCamera();
  map.flyTo({ center: [30, 20], scale: home.scale * 2 }, 160);
  await vi.advanceTimersByTimeAsync(80);
  expect(map.getCenter()[0]).toBeGreaterThan(0);
  map.resetView();
  expect(map.getCamera()).toEqual(home);
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ camera: home }));
  const count = changed.mock.calls.length;
  await vi.advanceTimersByTimeAsync(200);
  expect(changed).toHaveBeenCalledTimes(count);
  expect(map.getCamera()).toEqual(home);
});

it('uses immediate camera updates for zero-duration flights and cancels the previous flight', async () => {
  const map = await mount();
  vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  const target = { center: [-20, 1] as [number, number], scale: 1.5 };
  map.flyTo({ center: [8, 2], scale: 100 }, 200).flyTo(target, 0);
  await vi.advanceTimersByTimeAsync(225);
  expect(map.getCamera()).toEqual(target);
  expect(() => map.flyTo(target, -1)).toThrow();
  expect(() => map.jumpTo({ ...target, scale: 0 })).toThrow();
  expect(() => map.jumpTo({ center: [NaN, 1], scale: 1 })).toThrow();
  expect(map.getCamera()).toEqual(target);
});

it('cancels an in-progress animation before the first navigation sample', async () => {
  const map = await mount();
  vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  const canvas = map.getContainer().querySelector('canvas')!;
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, 400, 200);
  canvas.setPointerCapture = vi.fn();
  canvas.hasPointerCapture = () => false;
  map.jumpTo({ center: [0, 0], scale: 10 }).flyTo({ center: [10, 20], scale: 20 }, 150);
  function dispatch(type: string, x: number) {
    const event = new MouseEvent(type, { clientX: x, clientY: 100, button: 0, bubbles: true });
    Object.defineProperty(event, 'pointerId', { value: 4 });
    canvas.dispatchEvent(event);
  }
  dispatch('pointerdown', 100);
  dispatch('pointermove', 125);
  dispatch('pointerup', 125);
  const after = map.getCamera();
  expect(after.center[0]).toBeLessThan(0);
  await vi.advanceTimersByTimeAsync(220);
  expect(map.getCamera()).toEqual(after);
});

it.each(['EPSG:4326', 'EPSG:3857'] as const)(
  'updates an Earth scale readout from the same %s view and removes its listeners on detach',
  async (crs) => {
    const map = await mount({ crs });
    const control = new ScaleControl({
      showScale: true,
      showZoom: true,
      units: 'dual',
      maxWidth: 120,
    });
    map.addControl(control);
    const root = map.getContainer().querySelector<HTMLElement>('.emap-scale-ctrl')!;
    const summary = root.querySelector('.emap-scale-summary')!;
    const distance = root.querySelector('.emap-scale-bar-text')!;
    const denominator = () =>
      Number(
        summary
          .textContent!.split(' · ')[0]
          .slice(2)
          .replace(/[^0-9]/g, ''),
      );
    const initialScale = crs === 'EPSG:4326' ? 8 : 0.005;
    map.jumpTo({ center: [0, 0], scale: initialScale });
    const first = denominator();
    expect(first).toBeGreaterThan(0);
    expect(summary.textContent).toContain('z' + map.getZoom().toFixed(2));
    expect(distance.textContent).toMatch(/(km|m).*(ft|mi)/);
    const width = parseFloat(root.style.getPropertyValue('--emap-scale-width'));
    expect(width).toBeGreaterThan(0);
    expect(width).toBeLessThanOrEqual(120);
    map.jumpTo({ center: [1, 0], scale: initialScale * 2 });
    expect(Math.abs(denominator() - first / 2)).toBeLessThanOrEqual(1);
    map.removeControl(control);
    const last = summary.textContent;
    map.resetView();
    expect(summary.textContent).toEqual(last);
    expect(root.isConnected).toBe(false);
  },
);
it('recalculates native view coordinates when switching display CRS and keeps source storage in its original grid', async () => {
  const map = await mount({ crs: CRSDefinitions.WGS84 });
  await map.addSource('station', {
    type: 'vector',
    crs: CRSDefinitions.WGS84,
    data: { type: 'Point', coordinates: [1, 2] },
  });
  map.setExtent([0, 0, 2, 4]);
  await map.setDisplayCRS('EPSG:3857');
  expect(map.getDisplayCRS().coordinateSystem).toBe('EPSG:3857');
  expect(map.getCenter()[0]).toBeCloseTo(111319.49, 1);
  expect(map.getSource('station')?.getBounds()).toEqual([1, 2, 1, 2]);
  await map.setDisplayCRS('EPSG:4326');
  expect(map.getCenter()[1]).toBeCloseTo(2, 4);
});
