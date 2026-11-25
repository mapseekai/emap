// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { StatusControl } from './status-control';

function stubMap(crs = 'EPSG:4326') {
  const listeners: Record<string, Function[]> = {};
  return {
    on: vi.fn((type: string, cb: Function) => {
      (listeners[type] ??= []).push(cb);
    }),
    off: vi.fn((type: string, cb: Function) => {
      listeners[type] = (listeners[type] ?? []).filter((c) => c !== cb);
    }),
    getCRS: () => crs,
    _emit: (type: string, e: unknown) => (listeners[type] ?? []).forEach((c) => c(e)),
    _count: (type: string) => (listeners[type] ?? []).length,
  };
}

describe('StatusControl (thin-shell over map.on(mousemove))', () => {
  it('onAdd subscribes map.on(mousemove); does NOT add a raw canvas listener', () => {
    const map = stubMap();
    const ctrl = new StatusControl({ showMousePos: true, showEPSG: false });
    ctrl.onAdd(map as any);
    expect(map.on).toHaveBeenCalledWith('mousemove', expect.any(Function));
    expect(map._count('mousemove')).toBe(1);
  });

  it('onAdd does NOT subscribe mousemove when showMousePos is false (zero-cost guarantee)', () => {
    const map = stubMap();
    const ctrl = new StatusControl({ showMousePos: false, showEPSG: false });
    ctrl.onAdd(map as any);
    expect(map._count('mousemove')).toBe(0);
    expect(map.on).not.toHaveBeenCalledWith('mousemove', expect.any(Function));
  });

  it('a PointerMoveEvent updates the mouse-position text from e.mapCoord (after rAF)', async () => {
    const map = stubMap();
    const ctrl = new StatusControl({ showMousePos: true, showEPSG: false });
    const el = ctrl.onAdd(map as any);
    map._emit('mousemove', {
      point: { x: 0, y: 0 },
      mapCoord: [12.3456789, -7.654321],
      originalEvent: new Event('pointermove'),
    });
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    const posEl = el.querySelector('.emap-status-mousepos') as HTMLElement;
    expect(posEl.textContent).toBe(' 12.3457, -7.6543');
  });

  it.each([
    ['webmercator', 'EPSG:3857'],
    ['wgs84', 'EPSG:4326'],
  ])('displays %s as canonical %s', (crs, expected) => {
    const map = stubMap(crs);
    const ctrl = new StatusControl({ showMousePos: false, showEPSG: true });
    const el = ctrl.onAdd(map as unknown as Parameters<StatusControl['onAdd']>[0]);
    const epsgEl = el.querySelector('.emap-status-epsg') as HTMLElement;
    expect(epsgEl.textContent).toBe(` | ${expected}`);
  });

  it('onRemove calls map.off(mousemove) with the same bound listener', () => {
    const map = stubMap();
    const ctrl = new StatusControl({ showMousePos: true, showEPSG: false });
    ctrl.onAdd(map as any);
    ctrl.onRemove();
    expect(map.off).toHaveBeenCalledWith('mousemove', expect.any(Function));
    expect(map._count('mousemove')).toBe(0);
  });

  it('cancels the old animation frame and accepts a move immediately after remount', () => {
    const frames: FrameRequestCallback[] = [];
    const request = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length - 1;
    });
    const cancel = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});
    const map = stubMap();
    const ctrl = new StatusControl({ showEPSG: false });
    const emit = (mapCoord: [number, number]) => {
      map._emit('mousemove', { mapCoord });
    };
    try {
      const oldRoot = ctrl.onAdd(map as unknown as Parameters<StatusControl['onAdd']>[0]);
      emit([1, 2]);
      ctrl.onRemove();
      const newRoot = ctrl.onAdd(map as unknown as Parameters<StatusControl['onAdd']>[0]);
      emit([3, 4]);

      expect(cancel).toHaveBeenCalledWith(0);
      expect(request).toHaveBeenCalledTimes(2);
      frames[0]?.(1);
      expect(oldRoot.textContent).toBe('');
      expect(newRoot.textContent).toBe('');
      emit([5, 6]);
      expect(request).toHaveBeenCalledTimes(2);
      frames[1]?.(2);
      expect(newRoot.textContent).toBe(' 3.0000, 4.0000');
    } finally {
      ctrl.onRemove();
      request.mockRestore();
      cancel.mockRestore();
    }
  });
});
