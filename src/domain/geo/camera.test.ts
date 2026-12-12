// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { Camera, type FlyToOptions } from './camera';
import { Bounds } from './bounds';

function hostStub() {
  let st = { center: [0, 0] as [number, number], scale: 1 };
  const fired: Array<{ type: string; e: any }> = [];
  return {
    host: {
      getCameraState: () => ({ center: [...st.center] as [number, number], scale: st.scale }),
      applyCameraState: (c: [number, number], s: number) => {
        st = { center: [c[0], c[1]], scale: s };
      },
      scaleFromZoom: (z: number) => Math.pow(2, z),
      fire: (type: string, e: any) => fired.push({ type, e }),
      requestRender: vi.fn(),
      getViewportSize: () => ({ width: 0, height: 0 }),
    },
    fired,
    state: () => st,
  };
}

describe('Camera.jumpTo', () => {
  it('applies center+scale instantly and fires move/zoom lifecycle synchronously', () => {
    const { host, fired, state } = hostStub();
    const cam = new Camera(host as any);
    cam.jumpTo({ center: [10, 20], zoom: 3 });
    expect(state()).toEqual({ center: [10, 20], scale: 8 });
    const types = fired.map((f) => f.type);
    expect(types).toEqual(['movestart', 'zoomstart', 'move', 'zoom', 'moveend', 'zoomend']);
    expect(fired.at(-1)!.e).toMatchObject({ center: [10, 20], zoom: expect.any(Number) });
    expect(host.requestRender).toHaveBeenCalled();
  });

  it('pure pan (zoom unchanged) fires only move* — no zoom*', () => {
    const { host, fired } = hostStub();
    const cam = new Camera(host as any);
    cam.jumpTo({ center: [5, 5] });
    expect(fired.map((f) => f.type)).toEqual(['movestart', 'move', 'moveend']);
  });

  it('accepts scale directly (CRS-agnostic path) and omitted fields keep current', () => {
    const { host, state } = hostStub();
    const cam = new Camera(host as any);
    cam.jumpTo({ scale: 4 });
    expect(state()).toEqual({ center: [0, 0], scale: 4 });
    cam.jumpTo({ center: [9, 9] });
    expect(state()).toEqual({ center: [9, 9], scale: 4 });
  });

  it('throws on non-finite center/zoom/scale', () => {
    const { host } = hostStub();
    const cam = new Camera(host as any);
    expect(() => cam.jumpTo({ center: [NaN, 0] })).toThrow(/finite/);
    expect(() => cam.jumpTo({ zoom: Infinity })).toThrow(/finite/);
    expect(() => cam.jumpTo({ scale: -1 })).toThrow(/finite|positive/);
  });
});

describe('Camera.easeTo', () => {
  it('duration:0 / animate:false delegates to the jump path (no tween, sync lifecycle)', () => {
    const { host, fired, state } = hostStub();
    const cam = new Camera(host as any);
    cam.easeTo({ center: [7, 8], scale: 5, duration: 0 });
    expect(state()).toEqual({ center: [7, 8], scale: 5 });
    expect(fired.map((f) => f.type)).toEqual([
      'movestart',
      'zoomstart',
      'move',
      'zoom',
      'moveend',
      'zoomend',
    ]);
    expect(cam.isMoving()).toBe(false);
  });

  it('animates over ticks: one movestart, ≥1 move, lands exactly on target, one moveend', () => {
    vi.useFakeTimers();
    const { host, fired, state } = hostStub();
    const cam = new Camera(host as any);
    cam.easeTo({ center: [100, 0], scale: 4, duration: 100, easing: (t) => t });
    expect(cam.isMoving()).toBe(true);
    expect(fired.filter((f) => f.type === 'movestart')).toHaveLength(1);
    vi.advanceTimersByTime(200);
    const t = fired.map((f) => f.type);
    expect(t.filter((x) => x === 'movestart')).toHaveLength(1);
    expect(t.filter((x) => x === 'move').length).toBeGreaterThanOrEqual(1);
    expect(t.filter((x) => x === 'moveend')).toHaveLength(1);
    expect(state().center[0]).toBeCloseTo(100, 6);
    expect(state().scale).toBeCloseTo(4, 6);
    expect(cam.isMoving()).toBe(false);
    vi.useRealTimers();
  });

  it('a second easeTo mid-flight cancels the first; first moveend precedes second movestart', () => {
    vi.useFakeTimers();
    const { host, fired } = hostStub();
    const cam = new Camera(host as any);
    cam.easeTo({ center: [50, 50], scale: 2, duration: 100, easing: (t) => t });
    vi.advanceTimersByTime(30);
    cam.easeTo({ center: [0, 0], scale: 1, duration: 100, easing: (t) => t });
    const types = fired.map((f) => f.type);
    const firstEnd = types.indexOf('moveend');
    const secondStart = types.indexOf('movestart', types.indexOf('movestart') + 1);
    expect(firstEnd).toBeGreaterThanOrEqual(0);
    expect(secondStart).toBeGreaterThan(firstEnd);
    vi.advanceTimersByTime(200);
    expect(cam.isMoving()).toBe(false);
    expect(fired.filter((f) => f.type === 'moveend')).toHaveLength(2);
    vi.useRealTimers();
  });

  it('stop() mid-flight cancels and fires terminal events; no-op when idle', () => {
    vi.useFakeTimers();
    const { host, fired } = hostStub();
    const cam = new Camera(host as any);
    cam.easeTo({ center: [9, 9], scale: 3, duration: 100, easing: (t) => t });
    vi.advanceTimersByTime(20);
    cam.stop();
    expect(fired.map((f) => f.type)).toContain('moveend');
    expect(cam.isMoving()).toBe(false);
    const n = fired.length;
    cam.stop();
    expect(fired.length).toBe(n);
    vi.useRealTimers();
  });
});

describe('Camera wrappers / fitBounds / flyTo', () => {
  it('setCenter/setZoom/zoomTo/panTo/panBy delegate correctly', () => {
    const { host, state } = hostStub();
    const cam = new Camera(host as any);
    cam.setCenter([3, 4]);
    expect(state().center).toEqual([3, 4]);
    cam.setZoom(2);
    expect(state().scale).toBe(4);
    cam.zoomTo(3, { duration: 0 });
    expect(state().scale).toBe(8);
    cam.panTo([10, 10], { duration: 0 });
    expect(state().center).toEqual([10, 10]);
    expect(state().scale).toBe(8);
  });

  it('panBy shifts the centre by a pixel delta converted through current scale', () => {
    const { host, state } = hostStub();
    const cam = new Camera(host as any);
    cam.jumpTo({ center: [0, 0], scale: 2 });
    cam.panBy([20, 10], { duration: 0 });
    expect(state().center[0]).toBeCloseTo(10, 6);
    expect(Math.abs(state().center[1])).toBeCloseTo(5, 6);
  });

  it('fitBounds centres on the bounds and never exceeds maxScale; zero-area → maxScale/current', () => {
    const { host, state } = hostStub();
    const cam = new Camera(host as any);
    (host as any).getViewportSize = () => ({ width: 800, height: 600 });
    cam.fitBounds(new Bounds(0, 0, 100, 50), { padding: 0, duration: 0 });
    expect(state().center).toEqual([50, 25]);
    expect(state().scale).toBeGreaterThan(0);
    cam.fitBounds(new Bounds(10, 10, 10, 10), { duration: 0, maxScale: 7 });
    expect(state().center).toEqual([10, 10]);
    expect(state().scale).toBeLessThanOrEqual(7);
  });

  it('flyTo lands exactly on target and (for a far jump) zoom is non-monotonic', () => {
    vi.useFakeTimers();
    const { host } = hostStub();
    (host as any).getViewportSize = () => ({ width: 800, height: 600 });
    const cam = new Camera(host as any);
    cam.jumpTo({ center: [0, 0], scale: 8 });
    const scales: number[] = [];
    let lastC: [number, number] = [0, 0];
    let lastS = 0;
    (host as any).applyCameraState = (c: [number, number], s: number) => {
      scales.push(s);
      lastC = c;
      lastS = s;
    };
    cam.flyTo({ center: [10000, 10000], scale: 8, duration: 200, easing: (t) => t });
    vi.advanceTimersByTime(400);
    expect(scales.some((s) => s < 8)).toBe(true);
    expect(lastC[0]).toBeCloseTo(10000, 3);
    expect(lastC[1]).toBeCloseTo(10000, 3);
    expect(lastS).toBeCloseTo(8, 6);
    vi.useRealTimers();
  });

  it('flyTo speed overrides duration (MapLibre parity) and still lands exactly', () => {
    vi.useFakeTimers();
    const { host, state } = hostStub();
    (host as any).getViewportSize = () => ({ width: 800, height: 600 });
    const cam = new Camera(host as any);
    cam.jumpTo({ center: [0, 0], scale: 8 });
    cam.flyTo({ center: [4000, 0], scale: 8, speed: 50, duration: 999999, easing: (t) => t });
    expect(cam.isMoving()).toBe(true);
    vi.advanceTimersByTime(2000);
    expect(cam.isMoving()).toBe(false);
    expect(state().center[0]).toBeCloseTo(4000, 3);
    expect(state().scale).toBeCloseTo(8, 6);
    vi.useRealTimers();
  });

  it.each<FlyToOptions>([
    { speed: 1 },
    { center: [3, 5], duration: 0 },
  ])('completes a zero-duration flight synchronously (%j)', (options) => {
    vi.useFakeTimers();
    const { host, fired, state } = hostStub();
    host.getViewportSize = () => ({ width: 800, height: 600 });
    const cam = new Camera(host);
    try {
      cam.flyTo(options);
      expect(state()).toEqual({ center: options.center ?? [0, 0], scale: 1 });
      expect(fired.map(({ type }) => type)).toEqual(['movestart', 'move', 'moveend']);
      expect(cam.isMoving()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      cam.stop();
      vi.useRealTimers();
    }
  });

  it('animates a speed-based flight that changes only scale', () => {
    vi.useFakeTimers();
    const { host, fired, state } = hostStub();
    host.getViewportSize = () => ({ width: 800, height: 600 });
    const cam = new Camera(host);
    try {
      cam.flyTo({ scale: 4, speed: 10 });
      expect(cam.isMoving()).toBe(true);
      expect(fired.map(({ type }) => type)).toEqual(['movestart', 'zoomstart']);
      vi.advanceTimersByTime(500);
      expect(state()).toEqual({ center: [0, 0], scale: 4 });
      expect(fired.map(({ type }) => type).slice(-4)).toEqual([
        'move',
        'zoom',
        'moveend',
        'zoomend',
      ]);
      expect(cam.isMoving()).toBe(false);
    } finally {
      cam.stop();
      vi.useRealTimers();
    }
  });

  it('flyTo throws on non-positive / non-finite speed', () => {
    const { host } = hostStub();
    (host as any).getViewportSize = () => ({ width: 800, height: 600 });
    const cam = new Camera(host as any);
    expect(() => cam.flyTo({ center: [1, 1], speed: 0 })).toThrow(/speed/);
    expect(() => cam.flyTo({ center: [1, 1], speed: -2 })).toThrow(/speed/);
    expect(() => cam.flyTo({ center: [1, 1], speed: Infinity })).toThrow(/speed|finite/);
  });
});

describe('reentrant camera animation events', () => {
  it.each([
    'easeTo',
    'flyTo',
  ] as const)('keeps a replacement started inside %s movestart', (method) => {
    vi.useFakeTimers();
    const { host, fired, state } = hostStub();
    const cam = new Camera(host);
    host.getViewportSize = () => ({ width: 800, height: 600 });
    const record = host.fire;
    let replaced = false;
    host.fire = (type, event) => {
      const count = record(type, event);
      if (type === 'movestart' && !replaced) {
        replaced = true;
        cam.easeTo({ center: [17, 9], duration: 50 });
      }
      return count;
    };

    try {
      cam[method]({ center: [100, 50], scale: 3, duration: 200 });
      vi.advanceTimersByTime(300);
      expect(state()).toEqual({ center: [17, 9], scale: 1 });
      expect(fired.filter(({ type }) => type === 'moveend')).toHaveLength(2);
      expect(fired.map(({ type }) => type)).not.toContain('zoomstart');
      expect(cam.isMoving()).toBe(false);
    } finally {
      cam.stop();
      vi.useRealTimers();
    }
  });

  it.each([
    'easeTo',
    'flyTo',
  ] as const)('keeps a replacement stoppable after the final %s move', (method) => {
    vi.useFakeTimers();
    const { host, fired, state } = hostStub();
    const cam = new Camera(host);
    host.getViewportSize = () => ({ width: 800, height: 600 });
    const record = host.fire;
    let replaced = false;
    host.fire = (type, event) => {
      const count = record(type, event);
      if (type === 'move' && event.center[0] === 100 && !replaced) {
        replaced = true;
        cam.flyTo({ center: [200, 50], scale: 5, duration: 200 });
      }
      return count;
    };

    try {
      cam[method]({ center: [100, 50], scale: 3, duration: 50 });
      vi.advanceTimersByTime(100);
      expect(replaced).toBe(true);
      expect(cam.isMoving()).toBe(true);
      expect(fired.filter(({ type }) => type === 'moveend')).toHaveLength(1);
      cam.stop();
      const stopped = state();
      vi.advanceTimersByTime(300);
      expect(state()).toEqual(stopped);
      expect(fired.filter(({ type }) => type === 'moveend')).toHaveLength(2);
      expect(cam.isMoving()).toBe(false);
    } finally {
      cam.stop();
      vi.useRealTimers();
    }
  });

  it('keeps the animation requested by a cancelled movement’s end listener', () => {
    vi.useFakeTimers();
    const { host, state } = hostStub();
    const cam = new Camera(host);
    host.getViewportSize = () => ({ width: 800, height: 600 });
    const record = host.fire;
    let redirected = false;
    host.fire = (type, event) => {
      const count = record(type, event);
      if (type === 'moveend' && !redirected) {
        redirected = true;
        cam.easeTo({ center: [37, 41], duration: 50 });
      }
      return count;
    };

    try {
      cam.easeTo({ center: [100, 0], duration: 200 });
      vi.advanceTimersByTime(20);
      cam.flyTo({ center: [200, 0], duration: 100 });
      vi.advanceTimersByTime(300);
      expect(state().center).toEqual([37, 41]);
      expect(cam.isMoving()).toBe(false);
    } finally {
      cam.stop();
      vi.useRealTimers();
    }
  });
});
