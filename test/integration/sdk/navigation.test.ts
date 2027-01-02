// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { host, mount } from './display-host';
import { createWorkspace, viewerPreset } from '../../../src';

afterEach(() => {
  vi.useRealTimers();
});
function animate() {
  vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame'] });
}

it('pans in CSS pixels in each axis and preserves a noncentral anchor through every zoom frame', async () => {
  const map = await mount({ pixelRatio: 2 });
  animate();
  map.jumpTo({ center: [3, 4], scale: 5 });
  expect(map.easeTo({ offset: [30, -40], duration: 0 })).toBe(map);
  expect(map.getCenter()).toEqual([-3, -4]);
  expect(map.project(3, 4)).toEqual([230, 60]);
  const anchor: [number, number] = [320, 40];
  const world = map.unproject(...anchor);
  const moved = vi.fn();
  map.on('move', moved);
  map.easeTo({ anchor, scale: 20, duration: 160 });
  anchor[0] = 0;
  for (let frame = 1; frame <= 10; frame++) {
    vi.advanceTimersToNextFrame();
    const screen = map.project(...world);
    expect(screen[0]).toBeCloseTo(320, 8);
    expect(screen[1]).toBeCloseTo(40, 8);
    if (frame === 5) expect(map.getCamera().scale).toBeCloseTo(10, 8);
  }
  expect(map.getCamera().scale).toBe(20);
  expect(map.getCenter()).toEqual([15, 5]);
  expect(map.getExtent()).toEqual([5, 0, 25, 10]);
  expect(moved).toHaveBeenCalledTimes(10);
});

it('uses a private destination and snaps to its exact display center and scale on the last frame', async () => {
  const map = await mount();
  animate();
  const center: [number, number] = [82, -5];
  const to = { center, scale: 9.7 };
  map.flyTo(to, 96);
  center[0] = -88;
  to.scale = 0.002;
  vi.advanceTimersByTime(96);
  expect(map.getCenter()[0]).toBeCloseTo(82);
  expect(map.getCenter()[1]).toBeCloseTo(-5);
  expect(map.getCamera().scale).toBe(9.7);
  map.easeTo({ center: [-14, 18], duration: 64 });
  vi.advanceTimersByTime(64);
  expect(map.getCenter()[0]).toBeCloseTo(-14, 12);
  expect(map.getCenter()[1]).toBeCloseTo(18, 12);
  expect(map.getCamera().scale).toBe(9.7);
});

it('freezes a flight on stop or abort and ignores cancellation from a superseded owner', async () => {
  const map = await mount();
  animate();
  const early = new AbortController(),
    later = new AbortController();
  map.jumpTo({ center: [0, 0], scale: 5 });
  map.easeTo({ center: [12, 6], duration: 160, signal: early.signal });
  vi.advanceTimersByTime(32);
  expect(map.getCenter()[0]).toBeGreaterThan(0);
  map.easeTo({ center: [14, 7], duration: 80, signal: later.signal });
  early.abort();
  vi.advanceTimersByTime(48);
  const halfway = map.getCamera();
  expect(halfway.center[0]).toBeGreaterThan(5);
  expect(halfway.center[0]).toBeLessThan(14);
  later.abort();
  const stopped = vi.fn();
  map.on('move', stopped);
  vi.advanceTimersByTime(180);
  expect(map.getCamera()).toEqual(halfway);
  map.flyTo({ center: [30, 1], scale: 40 }, 64);
  expect(map.stop().stop()).toBe(map);
  vi.advanceTimersByTime(100);
  expect(stopped).not.toHaveBeenCalled();
  const cancelled = AbortSignal.abort();
  map.easeTo({ center: [30, 1], signal: cancelled, duration: 0 });
  expect(map.getCamera()).toEqual(halfway);
});

it('rejects invalid navigation before interrupting the previous animation', async () => {
  const map = await mount();
  animate();
  map.jumpTo({ center: [0, 0], scale: 4 }).easeTo({ center: [9, 5], duration: 64 });
  for (const options of [
    { offset: [NaN, 1] },
    { scale: Infinity },
    { scale: 0 },
    { scale: 5, anchor: [NaN, 0] },
    { center: [0, 0], duration: -1 },
  ] as const) {
    expect(() => map.easeTo(options)).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  }
  vi.advanceTimersByTime(96);
  expect(map.getCamera()).toEqual({ center: [9, 5], scale: 4 });
});

it.each(['pointerdown', 'Escape', 'blur', 'detached host'])(
  'hands navigation back on %s before the next frame',
  async (reason) => {
    const map = await mount();
    animate();
    const canvas = map.getContainer().querySelector('canvas')!;
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 400, 200);
    canvas.setPointerCapture = vi.fn();
    canvas.hasPointerCapture = () => false;
    canvas.focus();
    map.jumpTo({ center: [0, 0], scale: 4 }).flyTo({ center: [25, 15], scale: 8 }, 200);
    vi.advanceTimersByTime(48);
    const before = map.getCamera();
    if (reason === 'pointerdown')
      canvas.dispatchEvent(
        new MouseEvent('pointerdown', { clientX: 100, clientY: 100, button: 0 }),
      );
    if (reason === 'Escape') canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    if (reason === 'blur') canvas.blur();
    if (reason === 'detached host') map.getContainer().remove();
    vi.advanceTimersByTime(240);
    expect(map.getCamera()).toEqual(before);
  },
);

it('cancels one map immediately on disposal and lets the other camera in the same workspace finish', async () => {
  const workspace = await createWorkspace({ preset: viewerPreset });
  try {
    const a = await mount({ workspace }),
      b = await mount({ workspace });
    animate();
    const route = { center: [15, 7] as [number, number], scale: 5 };
    const moved = vi.fn();
    a.on('move', moved);
    a.easeTo({ ...route, duration: 80 });
    b.easeTo({ ...route, duration: 80 });
    const closed = a.dispose();
    vi.advanceTimersByTime(100);
    await closed;
    expect(moved).not.toHaveBeenCalled();
    expect(() => a.easeTo(route)).toThrowError(
      expect.objectContaining({ code: 'SERVICE_DISPOSED' }),
    );
    expect(b.getCamera()).toEqual(route);
    await b.dispose();
  } finally {
    await workspace.dispose();
  }
});

it('measures the current display grid in CSS pixels and drops a previous result on movement, resize or closure', async () => {
  const { container, measure } = host();
  const map = await mount({ container, pixelRatio: 2, crs: 'EPSG:4326' });
  map.jumpTo({ center: [0, 0], scale: 10 });
  const equator = await map.getScaleMetrics();
  expect(equator?.metersPerPixel).toBeCloseTo(11131.949, 2);
  expect(equator?.scaleDenominator).toBeCloseTo((11131.949079 * 96) / 0.0254, 1);
  expect(equator?.zoom).toBeUndefined();
  const request = map.getScaleMetrics();
  map.jumpTo({ center: [0, 60], scale: 10 });
  await expect(request).resolves.toBeNull();
  const north = await map.getScaleMetrics({ dpi: 192 });
  expect(north?.metersPerPixel).toBeCloseTo(5579.9996, 1);
  expect(north?.scaleDenominator).toBeCloseTo((5579.9996 * 192) / 0.0254, -1);
  const resized = map.getScaleMetrics();
  measure(500, 300);
  map.resize();
  await expect(resized).resolves.toBeNull();
  const closing = map.getScaleMetrics();
  await map.dispose();
  await expect(closing).resolves.toBeNull();
});

it('returns no Earth scale while awaiting a nonempty mount and measures Mercator after layout', async () => {
  const { container, measure } = host(0, 0);
  const map = await mount({ container, crs: 'EPSG:3857' });
  await expect(map.getScaleMetrics()).resolves.toBeNull();
  measure(400, 200);
  map.resize().jumpTo({ center: [0, 0], scale: 2 });
  expect(await map.getScaleMetrics()).toMatchObject({
    metersPerPixel: expect.closeTo(0.5, 6),
    zoom: map.getZoom(),
  });
  await expect(map.getScaleMetrics({ dpi: 0 })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
});

it('keeps a move-listener replacement active when the outgoing frame is cancelled from that listener', async () => {
  const map = await mount();
  animate();
  map.jumpTo({ center: [0, 0], scale: 4 });
  const previous = new AbortController();
  map.once('move', () => {
    map.easeTo({ offset: [20, 0], duration: 48 });
    previous.abort();
  });
  map.flyTo({ center: [20, 6], scale: 4 }, 240, previous.signal);
  vi.advanceTimersByTime(16);
  const halfway = map.getCenter();
  vi.advanceTimersByTime(320);
  expect(map.getCenter()[0]).toBeCloseTo(halfway[0] - 5, 10);
  expect(map.getCenter()[1]).toBeCloseTo(halfway[1], 10);
});

it('samples the requested latitude and discards a projected scale request after a new fit', async () => {
  const map = await mount({ crs: 'EPSG:4326' });
  map.jumpTo({ center: [0, 30], scale: 5 });
  const top = await map.getScaleMetrics({ calculationMethod: 'top' });
  const center = await map.getScaleMetrics();
  const bottom = await map.getScaleMetrics({ calculationMethod: 'bottom' });
  const mean = await map.getScaleMetrics({ calculationMethod: 'average' });
  expect(top?.metersPerPixel).toBeLessThan(center!.metersPerPixel);
  expect(bottom?.metersPerPixel).toBeGreaterThan(center!.metersPerPixel);
  expect(mean?.metersPerPixel).toBeCloseTo(
    (top!.metersPerPixel + center!.metersPerPixel + bottom!.metersPerPixel) / 3,
    7,
  );
  await map.setDisplayCRS('EPSG:3857');
  const previous = map.getScaleMetrics();
  map.setExtent([-100, -50, 100, 50]);
  await expect(previous).resolves.toBeNull();
  expect((await map.getScaleMetrics())?.metersPerPixel).toBeCloseTo(0.5, 6);
});

it('zooms out during long flights while ease keeps the same scale for a centered pan', async () => {
  const map = await mount();
  animate();
  const home = { center: [-100, 5] as [number, number], scale: 8 };
  const target = { center: [100, 5] as [number, number], scale: 8 };
  map.jumpTo(home).flyTo(target, 160);
  vi.advanceTimersByTime(80);
  expect(map.getCamera().scale).toBeCloseTo(2);
  expect(map.getExtent()[0]).toBeLessThanOrEqual(-100);
  expect(map.getExtent()[2]).toBeGreaterThanOrEqual(100);
  vi.advanceTimersByTime(80);
  expect(map.getCamera()).toEqual(target);
  map.easeTo({ center: home.center, duration: 160 });
  vi.advanceTimersByTime(80);
  expect(map.getCamera()).toEqual({ center: [0, 5], scale: 8 });
  vi.advanceTimersByTime(80);
  expect(map.getCamera()).toEqual(home);
});
