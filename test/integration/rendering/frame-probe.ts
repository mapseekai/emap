import { vi } from 'vitest';
import type { MapInstance } from '../../../src/runtime/sdk/emap';

export function drawing(canvas: HTMLCanvasElement) {
  const save: Partial<CanvasRenderingContext2D>[] = [];
  const calls: string[] = [];
  const api = {
    canvas,
    globalAlpha: 1,
    fillStyle: 'black',
    strokeStyle: 'black',
    lineWidth: 1,
    save: vi.fn(() => {
      save.push({
        globalAlpha: api.globalAlpha,
        strokeStyle: api.strokeStyle,
        fillStyle: api.fillStyle,
        lineWidth: api.lineWidth,
      });
    }),
    restore: vi.fn(() => {
      Object.assign(api, save.pop());
    }),
    arc: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    rect: vi.fn(),
    beginPath: vi.fn(),
    fill: vi.fn((_rule?: CanvasFillRule) => calls.push(String(api.fillStyle))),
    stroke: vi.fn(() => calls.push(String(api.strokeStyle))),
    setLineDash: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    setTransform: vi.fn(),
    resetTransform: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    scale: vi.fn(),
    drawImage: vi.fn(),
    putImageData: vi.fn(),
    createImageData: (width: number, height: number) => ({
      width,
      height,
      data: new Uint8ClampedArray(width * height * 4),
    }),
    fillText: vi.fn(),
    strokeText: vi.fn(),
    measureText: (text: string) => ({
      width: text.length * 6,
      actualBoundingBoxAscent: 8,
      actualBoundingBoxDescent: 2,
    }),
    getImageData: () => ({ data: Uint8ClampedArray.of(32, 64, 96, 255) }),
  };
  return { api, calls };
}

/** Record only the browser's output ports. All scheduling, map state and geometry come from production. */
export function frameProbe(width = 400, height = 300) {
  const pending = new Map<number, FrameRequestCallback>();
  let id = 0,
    now = 0;
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn((frame: FrameRequestCallback) => {
      pending.set(++id, frame);
      return id;
    }),
  );
  vi.stubGlobal(
    'cancelAnimationFrame',
    vi.fn((handle: number) => pending.delete(handle)),
  );
  const contexts = new Map<HTMLCanvasElement, ReturnType<typeof drawing>>();
  const iface: { getContext(type: string): unknown } = HTMLCanvasElement.prototype;
  vi.spyOn(iface, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
    kind: string,
  ) {
    if (kind !== '2d') return null;
    if (!contexts.has(this)) contexts.set(this, drawing(this));
    return contexts.get(this)!.api;
  });
  const container = document.createElement('div');
  const resize = (w: number, h: number) => {
    Object.defineProperties(container, {
      clientWidth: { configurable: true, value: w },
      clientHeight: { configurable: true, value: h },
    });
  };
  resize(width, height);
  document.body.append(container);
  const step = (timestamp?: number) => {
    const tasks = Array.from(pending.entries());
    now = timestamp ?? now + 16;
    for (const [key, callback] of tasks) if (pending.delete(key)) callback(now);
  };
  const flush = () => {
    for (let i = 0; pending.size && i < 10; i++) step();
    if (pending.size) throw new Error('Frame loop did not settle');
  };
  const bind = (map: MapInstance) => {
    const canvas = container.querySelector<HTMLCanvasElement>('canvas[data-renderer]')!;
    const held = new Set<number>();
    Object.assign(canvas, {
      getBoundingClientRect: () => ({
        left: 0,
        top: 0,
        width: container.clientWidth,
        height: container.clientHeight,
      }),
      setPointerCapture: (id: number) => held.add(id),
      hasPointerCapture: (id: number) => held.has(id),
      releasePointerCapture: (id: number) => held.delete(id),
    });
    function send(type: string, x: number, y: number, pointerId = 1) {
      const [clientX, clientY] = map.project(x, y);
      canvas.dispatchEvent(
        Object.assign(new MouseEvent(type, { button: 0, clientX, clientY }), { pointerId }),
      );
    }
    return { canvas, send, held };
  };
  return { pending, contexts, container, resize, step, flush, bind };
}
