// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { canvasPainterPlugin } from '../../../src/engine/providers/workspace/canvas-plugin';
import { resolvePlugins } from '../../../src/runtime/presets';
import { Emap } from '../../../src/engine/map/map';
import type { EditPainter } from '../../../src/engine/rendering/painter';
import type { PainterFactoryContract } from '../../../src/runtime/services/contracts/painter-factory';
import type { Plugin } from 'cordis';
function fakePainter(): EditPainter {
  return {
    backend: 'canvas2d',
    resize: vi.fn(),
    setPixelRatio: vi.fn(),
    setTransform: vi.fn(),
    clear: vi.fn(),
    drawPaths: vi.fn(),
    drawArcs: vi.fn(),
    drawPoints: vi.fn(),
    drawPolygonFill: vi.fn(),
    drawRasterImage: vi.fn(),
    drawVertexDots: vi.fn(),
    drawVertexBand: vi.fn(),
    drawDrawingOverlay: vi.fn(),
    drawMeasurementOverlay: vi.fn(),
    dispose: vi.fn(),
  };
}
function provider(create: PainterFactoryContract['create']): Plugin.Object {
  return {
    name: 'provider.renderer',
    provide: ['painterFactory'],
    apply(ctx) {
      ctx.provide('painterFactory', { create });
    },
  };
}
describe('asynchronous formal renderer lifecycle', () => {
  it('preserves an explicit legacy Canvas factory instead of installing competing factories', () => {
    const plugins = resolvePlugins({ plugins: [canvasPainterPlugin] });
    expect(plugins.some((p) => p.name === 'provider.renderer')).toBe(false);
    expect(plugins.filter((p) => p.name === 'provider.canvas2d')).toHaveLength(1);
  });
  it('waits for both painters and dependent interaction plugins before readiness', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const painters = [fakePainter(), fakePainter()];
    let resolve!: (p: EditPainter) => void;
    const create = vi
      .fn<PainterFactoryContract['create']>()
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolve = r;
          }),
      )
      .mockResolvedValueOnce(painters[1]);
    const map = new Emap({ container: host, plugins: [provider(create)] });
    let ready = false;
    void map.ready.then(() => {
      ready = true;
    });
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    expect(ready).toBe(false);
    resolve(painters[0]);
    await map.ready;
    expect(map.getRenderer()).toBe('canvas2d');
    expect(map.ctx.get('dragPan')).toBeDefined();
    expect(map.ctx.get('scrollZoom')).toBeDefined();
    expect(create.mock.calls.map(([, o]) => o?.role)).toEqual(['main', 'overlay']);
    await map.dispose();
    expect(host.querySelectorAll('canvas')).toHaveLength(0);
    for (const p of painters) expect(p.dispose).toHaveBeenCalledOnce();
    host.remove();
  });
  it.each([
    'clearIcons',
    'dispose',
    'canvas resize',
  ] as const)('continues renderer cleanup after a %s failure', async (operation) => {
    const host = document.createElement('div');
    document.body.append(host);
    const main = fakePainter();
    const overlay = fakePainter();
    const create: PainterFactoryContract['create'] = (_canvas, options) =>
      options?.role === 'overlay' ? overlay : main;
    const map = new Emap({ container: host, plugins: [provider(create)] });
    try {
      await map.ready;
      const canvases = [...host.querySelectorAll('canvas')];
      expect(canvases).toHaveLength(2);
      for (const canvas of canvases) {
        canvas.width = 1024;
        canvas.height = 768;
      }

      const primary =
        operation === 'canvas resize'
          ? new DOMException('Cannot resize transferred canvas', 'InvalidStateError')
          : new Error('Main painter cleanup failed');
      if (operation === 'canvas resize') {
        Object.defineProperty(canvases[0], 'width', {
          get: () => 1024,
          set: () => {
            throw primary;
          },
        });
      } else {
        main[operation] = vi.fn().mockImplementationOnce(() => {
          throw primary;
        });
        overlay.dispose = vi.fn().mockImplementationOnce(() => {
          throw new Error('Overlay painter cleanup failed');
        });
      }
      const dispose = vi.spyOn(map.ctx.render, 'dispose');

      await map.dispose();

      expect(main.dispose).toHaveBeenCalledOnce();
      expect(overlay.dispose).toHaveBeenCalledOnce();
      expect(dispose.mock.results[0]?.type).toBe('throw');
      expect(dispose.mock.results[0]?.value).toBe(primary);
      for (const [index, canvas] of canvases.entries()) {
        expect(canvas.parentNode).toBeNull();
        expect([canvas.width, canvas.height]).toEqual(
          operation === 'canvas resize' && index === 0 ? [1024, 768] : [0, 0],
        );
      }
    } finally {
      await map.dispose();
      host.remove();
    }
  });
  it('renders a painter invalidation only after both canvases are initialized', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const callbacks: FrameRequestCallback[] = [];
    const requestFrame = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      callbacks.push(cb);
      return callbacks.length;
    });
    const main = fakePainter();
    let finishOverlay!: (p: EditPainter) => void;
    const create = vi
      .fn<PainterFactoryContract['create']>()
      .mockImplementationOnce((_canvas, options) => {
        options?.invalidate('geometry');
        return main;
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishOverlay = resolve;
          }),
      );
    const map = new Emap({ container: host, plugins: [provider(create)] });
    try {
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
      expect(callbacks).toHaveLength(0);
      finishOverlay(fakePainter());
      await map.ready;
      expect(callbacks).toHaveLength(1);
      callbacks.shift()?.(0);
      expect(main.clear).toHaveBeenCalledOnce();
    } finally {
      finishOverlay?.(fakePainter());
      await map.dispose();
      requestFrame.mockRestore();
      host.remove();
    }
  });
  it('cancels map initialization promptly and disposes a device that resolves late', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    let resolve!: (p: EditPainter) => void;
    const create = vi.fn<PainterFactoryContract['create']>(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const map = new Emap({ container: host, plugins: [provider(create)] });
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    await map.dispose();
    await expect(map.ready).rejects.toThrow();
    expect(host.querySelectorAll('canvas')).toHaveLength(0);
    const late = fakePainter();
    resolve(late);
    await Promise.resolve();
    await Promise.resolve();
    expect(late.dispose).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledOnce();
    host.remove();
  });
  it('rejects an unavailable painter and cleans already-created DOM without mounting a fallback', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const create = vi
      .fn<PainterFactoryContract['create']>()
      .mockRejectedValue(new Error('GPU unavailable'));
    await expect(Emap.create({ container: host, plugins: [provider(create)] })).rejects.toThrow(
      'GPU unavailable',
    );
    expect(create).toHaveBeenCalledOnce();
    expect(host.querySelectorAll('canvas')).toHaveLength(0);
    host.remove();
  });
});
