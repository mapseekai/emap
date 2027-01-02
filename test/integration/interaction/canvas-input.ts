import type { MapInstance, XY } from '@mapseekai/emap';
import { afterEach, beforeEach, vi } from 'vitest';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
});
afterEach(() => {
  vi.useRealTimers();
});

/** Sends data-space gestures through the displayed canvas, including pointer capture. */
export function canvasInput(map: MapInstance) {
  const canvas = map.getContainer().querySelector('canvas');
  if (!canvas) throw new Error('Map has no canvas');
  const captured = new Set<number>();
  const rect = () => new DOMRect(20, 10, 400, 200);
  Object.assign(canvas, {
    getBoundingClientRect: rect,
    setPointerCapture: (id: number) => captured.add(id),
    hasPointerCapture: (id: number) => captured.has(id),
    releasePointerCapture: (id: number) => captured.delete(id),
  });
  const send = (type: string, xy: XY, options: MouseEventInit & { pointerId?: number } = {}) => {
    const [x, y] = map.project(...xy);
    const event = new MouseEvent(type, {
      clientX: x + 20,
      clientY: y + 10,
      bubbles: true,
      cancelable: true,
      ...options,
    });
    Object.defineProperty(event, 'pointerId', { value: options.pointerId ?? 1 });
    canvas.dispatchEvent(event);
    return event;
  };
  const key = (value: string) => {
    const event = new KeyboardEvent('keydown', { key: value, cancelable: true, bubbles: true });
    canvas.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const click = (xy: XY, options: MouseEventInit = {}) => {
    send('pointerdown', xy, options);
    send('pointerup', xy, options);
    send('click', xy, options);
  };
  map.jumpTo({ center: [0, 0], scale: 10 });
  vi.advanceTimersToNextFrame();
  return { canvas, captured, send, key, click };
}
