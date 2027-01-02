// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { createViewer } from '../../../src/runtime/presets/viewer';

async function mounted() {
  const context = {
    resetTransform: vi.fn(),
    clearRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
  };
  const canvasAPI: { getContext(type: string): unknown } = HTMLCanvasElement.prototype;
  vi.spyOn(canvasAPI, 'getContext').mockReturnValue(context);
  const container = document.createElement('div');
  Object.defineProperties(container, { clientWidth: { value: 200 }, clientHeight: { value: 200 } });
  document.body.append(container);
  const map = await createViewer({ container, renderer: 'canvas2d', autoResize: false });
  const canvas = container.querySelector('canvas')!;
  const held = new Set<number>();
  const release = vi.fn((id: number) => held.delete(id));
  Object.assign(canvas, {
    setPointerCapture: (id: number) => held.add(id),
    hasPointerCapture: (id: number) => held.has(id),
    releasePointerCapture: release,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 200 }),
  });
  function send(type: string, id = 1) {
    canvas.dispatchEvent(
      Object.assign(new MouseEvent(type, { button: 0, clientX: 20, clientY: 12 }), {
        pointerId: id,
      }),
    );
  }
  const cancel = vi.fn();
  const pointerUp = vi.fn();
  const click = vi.fn();
  map.tools.register({ id: 'gesture', pointerDown: () => true, cancel, pointerUp, click });
  map.tools.activate('gesture');
  send('pointerdown');
  expect(held.has(1)).toBe(true);
  return { map, canvas, cancel, pointerUp, release, send, click };
}
afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('exclusive tool input', () => {
  it('reports one wheel burst, then cancels the timer on disable and disposal', async () => {
    const { map, canvas } = await mounted();
    vi.useFakeTimers();
    const events: string[] = [];
    try {
      map.on('interactionstart', () => events.push('start'));
      map.on('interactionend', () => events.push('end'));
      const wheel = () =>
        canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -25, clientX: 100, clientY: 100 }));
      for (let i = 0; i < 8; i++) {
        wheel();
        vi.advanceTimersByTime(45);
        expect(events).toEqual(['start']);
      }
      vi.advanceTimersByTime(160);
      expect(events).toEqual(['start', 'end']);
      wheel();
      map.tools.disable('wheel');
      expect(events).toEqual(['start', 'end', 'start', 'end']);
      map.tools.enable('wheel');
      wheel();
      await map.dispose();
      const count = events.length;
      vi.advanceTimersByTime(500);
      expect(events).toHaveLength(count);
    } finally {
      vi.useRealTimers();
      await map.dispose();
    }
  });
  it.each(['pointercancel', 'lostpointercapture', 'pointerup'])(
    'balances a drag and wheel overlap on %s',
    async (type) => {
      const { map, canvas, send } = await mounted();
      vi.useFakeTimers();
      try {
        map.tools.disable('gesture');
        const starts = vi.fn(),
          ends = vi.fn();
        map.on('interactionstart', starts);
        map.on('interactionend', ends);
        send('pointerdown');
        canvas.dispatchEvent(
          Object.assign(new MouseEvent('pointermove', { clientX: 40, clientY: 30 }), {
            pointerId: 1,
          }),
        );
        canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, clientX: 40, clientY: 30 }));
        vi.advanceTimersByTime(200);
        expect(starts).toHaveBeenCalledOnce();
        expect(ends).not.toHaveBeenCalled();
        send(type);
        expect(ends).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
        await map.dispose();
      }
    },
  );
  it.each(['Escape', 'pointercancel', 'lostpointercapture', 'replacement', 'programmatic'])(
    'ends an in-flight gesture exactly once on %s',
    async (action) => {
      const { map, canvas, cancel, pointerUp, release, send, click } = await mounted();
      try {
        if (action === 'Escape')
          canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        else if (action === 'replacement') {
          map.tools.register({ id: 'replacement', click });
          map.tools.activate('replacement');
        } else if (action === 'programmatic') map.tools.cancel();
        else send(action);
        send('lostpointercapture');
        send('pointerup');
        send('click');
        expect(release).toHaveBeenCalledExactlyOnceWith(1);
        expect(cancel).toHaveBeenCalledOnce();
        expect(pointerUp).not.toHaveBeenCalled();
        expect(click).not.toHaveBeenCalled();
      } finally {
        await map.dispose();
      }
    },
  );
  it('ignores other pointers, even during navigation configuration changes', async () => {
    const { map, send, cancel, pointerUp, release } = await mounted();
    try {
      send('pointercancel', 2);
      send('lostpointercapture', 2);
      map.tools.disable('wheel');
      expect(cancel).not.toHaveBeenCalled();
      send('pointerup');
      expect(pointerUp).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledExactlyOnceWith(1);
    } finally {
      await map.dispose();
    }
  });
});
