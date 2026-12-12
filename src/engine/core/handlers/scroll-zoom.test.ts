// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { ScrollZoomHandler } from './scroll-zoom';

describe('ScrollZoomHandler', () => {
  it('exposes name "scrollZoom" and is enabled by default', () => {
    const h = new ScrollZoomHandler(document.createElement('div'));
    expect(h.name).toBe('scrollZoom');
    expect(h.isEnabled()).toBe(true);
    h.destroy();
  });

  describe('DOM wheel input', () => {
    let element: HTMLDivElement;
    let handler: ScrollZoomHandler;
    const onGestureStart = vi.fn();
    const onZoom = vi.fn();

    beforeEach(() => {
      vi.useFakeTimers();
      element = document.createElement('div');
      handler = new ScrollZoomHandler(element, onGestureStart);
      handler.on('mousewheel', onZoom);
      onGestureStart.mockClear();
      onZoom.mockClear();
    });

    afterEach(() => {
      handler.destroy();
      vi.useRealTimers();
    });

    function wheel(deltaY = -100): WheelEvent {
      const event = new WheelEvent('wheel', { cancelable: true, deltaY, clientX: 20, clientY: 40 });
      element.dispatchEvent(event);
      return event;
    }

    it('leaves disabled wheel input alone and only zooms for new enabled input', () => {
      handler.disable();
      const disabled = wheel();
      handler.enable();
      vi.advanceTimersToNextFrame();

      expect({
        prevented: disabled.defaultPrevented,
        gesture: onGestureStart.mock.calls.length,
        zoom: onZoom.mock.calls.length,
      }).toEqual({ prevented: false, gesture: 0, zoom: 0 });
      expect(wheel().defaultPrevented).toBe(true);
      vi.advanceTimersToNextFrame();
      expect(onGestureStart).toHaveBeenCalledOnce();
      expect(onZoom).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ direction: 1, x: 20, y: 40 }),
      );
    });

    it('discards frames and direction history when a gesture is disabled', () => {
      expect(wheel().defaultPrevented).toBe(true);
      wheel();
      vi.advanceTimersToNextFrame();
      expect(onZoom).toHaveBeenCalledOnce();

      handler.disable();
      handler.enable();
      vi.advanceTimersToNextFrame();
      expect(onGestureStart).toHaveBeenCalledOnce();
      expect(onZoom).toHaveBeenCalledOnce();

      expect(wheel(100).defaultPrevented).toBe(true);
      vi.advanceTimersToNextFrame();
      expect(onZoom).toHaveBeenCalledTimes(2);
      expect(onZoom).toHaveBeenLastCalledWith(expect.objectContaining({ direction: -1 }));
    });
  });
});
