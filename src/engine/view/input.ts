import type { XY } from '../../domain/data/dataset';
import type { Tool, ToolEvent } from '../../domain/style/view';
import type { MapSurface } from './surface';

interface Gesture {
  readonly pointerId: number;
  readonly owner?: Tool;
  readonly start: XY;
  last: XY;
}

export function bindInput(surface: MapSurface) {
  const { tools, camera } = surface;
  const canvas = surface.scene.canvas;
  const scope = new AbortController();
  const { signal } = scope;
  const original = { tabIndex: canvas.tabIndex, touchAction: canvas.style.touchAction };
  canvas.tabIndex = 0;
  canvas.style.touchAction = 'none';
  let gesture: Gesture | undefined;
  let dragged = false;
  let panning = false;
  let wheel: ReturnType<typeof setTimeout> | undefined;
  const finishWheel = () => {
    if (wheel === undefined) return;
    clearTimeout(wheel);
    wheel = undefined;
    if (!panning) surface.endInteraction();
  };
  const finishPan = () => {
    if (!panning) return;
    panning = false;
    if (wheel === undefined) surface.endInteraction();
  };
  const pixel = (e: MouseEvent): XY => {
    const box = canvas.getBoundingClientRect();
    return [
      ((e.clientX - box.left) * camera.view.width) / box.width,
      ((e.clientY - box.top) * camera.view.height) / box.height,
    ];
  };
  const event = (e: MouseEvent, position = pixel(e)): ToolEvent => ({
    pixel: position,
    coordinate: camera.view.unproject(...position),
    shiftKey: e.shiftKey,
    altKey: e.altKey,
    ctrlKey: e.ctrlKey,
    metaKey: e.metaKey,
    button: e.button,
    get hits() {
      return surface.query(position, 6);
    },
  });
  const release = () => {
    if (!gesture) return;
    const { pointerId } = gesture;
    gesture = undefined;
    dragged = true;
    finishPan();
    if (canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId);
  };
  const reset = () => {
    camera.stop();
    release();
    finishWheel();
  };
  const changed = () => {
    if (gesture && (gesture.owner ? gesture.owner !== tools.current : !tools.enabled('pan')))
      release();
    if (!tools.enabled('wheel')) finishWheel();
  };
  const cancel = (e: PointerEvent) => {
    if (e.pointerId !== gesture?.pointerId) return;
    const owner = gesture?.owner;
    reset();
    if (owner) tools.cancel();
  };
  const report = (error: unknown) => surface.fire('error', { error });
  const nav = ['pan', 'wheel'].map((id) => tools.register({ id, mode: 'navigation' }));
  tools.enable('pan');
  tools.enable('wheel');
  tools.on('change', changed);
  tools.on('cancel', reset);
  canvas.addEventListener(
    'blur',
    () => {
      const owner = gesture?.owner;
      reset();
      if (owner) tools.cancel();
    },
    { signal },
  );

  canvas.addEventListener(
    'pointerdown',
    (e) => {
      if (gesture || (e.button !== 0 && e.button !== 1)) return;
      camera.stop();
      canvas.focus({ preventScroll: true });
      const pos = pixel(e);
      const active = tools.current;
      const owner = e.button === 0 && active?.pointerDown?.(event(e, pos)) ? active : undefined;
      dragged = false;
      if (active !== tools.current || (!owner && !tools.enabled('pan'))) return;
      gesture = { pointerId: e.pointerId, owner, start: pos, last: pos };
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch (error) {
        release();
        if (owner) tools.cancel();
        report(error);
      }
    },
    { signal },
  );
  canvas.addEventListener(
    'pointermove',
    (e) => {
      if (!gesture) {
        tools.current?.pointerMove?.(event(e));
        return;
      }
      if (gesture.pointerId !== e.pointerId) return;
      const position = pixel(e);
      const { start, last, owner } = gesture;
      if (!dragged && Math.hypot(position[0] - start[0], position[1] - start[1]) >= 3)
        dragged = true;
      gesture.last = position;
      if (owner) owner.pointerMove?.(event(e, position));
      else if (dragged) {
        if (!panning) {
          panning = true;
          surface.beginInteraction();
        }
        camera.pan(position[0] - last[0], position[1] - last[1]);
      }
    },
    { signal },
  );
  canvas.addEventListener(
    'pointerup',
    (e) => {
      if (!gesture || e.pointerId !== gesture.pointerId) return;
      const { owner } = gesture;
      gesture = undefined;
      finishPan();
      if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
      if (owner) {
        try {
          void Promise.resolve(owner.pointerUp?.(event(e))).catch(report);
        } catch (error) {
          report(error);
        }
      }
    },
    { signal },
  );
  canvas.addEventListener('lostpointercapture', cancel, { signal });
  canvas.addEventListener('pointercancel', cancel, { signal });
  canvas.addEventListener(
    'click',
    (e) => {
      if (!dragged) tools.current?.click?.(event(e));
    },
    { signal },
  );
  canvas.addEventListener('dblclick', (e) => tools.current?.doubleClick?.(event(e)), { signal });
  canvas.addEventListener(
    'wheel',
    (e) => {
      if (!tools.enabled('wheel')) return;
      e.preventDefault();
      const delta =
        e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? camera.view.height : 1);
      if (!delta) return;
      clearTimeout(wheel);
      wheel = setTimeout(finishWheel, 150);
      surface.beginInteraction();
      camera.zoomAt(pixel(e), Math.exp(-delta * 0.002));
    },
    { passive: false, signal },
  );
  canvas.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        tools.cancel();
      } else if (tools.current?.key?.(e.key)) e.preventDefault();
    },
    { signal },
  );
  return () => {
    scope.abort();
    tools.off('change', changed);
    tools.off('cancel', reset);
    const owner = gesture?.owner;
    reset();
    try {
      if (owner) tools.cancel();
    } finally {
      for (const unregister of nav) unregister();
      canvas.style.touchAction = original.touchAction;
      canvas.tabIndex = original.tabIndex;
    }
  };
}
