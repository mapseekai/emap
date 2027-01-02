// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import type { CRS } from '../../../src/domain/geo/crs/crs';
import type { BasemapAdapter } from '../../../src/domain/style/basemap';
import {
  attachBasemap,
  basemapCamera,
  type BasemapClient,
} from '../../../src/integrations/maplibre/basemap';
import { mapLibreBasemapPlugin } from '../../../src/runtime/plugins/basemap/plugin';
import { createRuntime } from '../../../src/runtime/sdk/runtime';

function instance() {
  const container = document.createElement('div');
  const handlers = new Map<string, Set<() => void>>();
  const camera = { center: [0, 0] as [number, number], scale: 1 };
  let crs: CRS = { type: 'epsg', coordinateSystem: 'EPSG:3857' };
  const client: BasemapClient = {
    getContainer: () => container,
    getCamera: () => camera,
    getDisplayCRS: () => crs,
    getExtent: () => [0, 0, 16, 16],
    on: (event, fn) => {
      const listeners = handlers.get(event) ?? new Set<() => void>();
      handlers.set(event, listeners);
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
  const update = (event: string) => {
    for (const fn of handlers.get(event) ?? []) fn();
  };
  return {
    container,
    client,
    camera,
    update,
    change: (next: CRS) => {
      crs = next;
      update('crs');
    },
  };
}
function provider() {
  return {
    setView: vi.fn<BasemapAdapter['setView']>(),
    resize: vi.fn(),
    setVisible: vi.fn(),
    dispose: vi.fn(),
  };
}

describe('optional basemap', () => {
  it('binds the injected map through Cordis and unregisters on dynamic unload', async () => {
    const local = instance(),
      backend = provider();
    const runtime = createRuntime({
      plugins: [
        (ctx) => {
          ctx.provide('clientMap', local.client);
        },
      ],
    });
    try {
      await runtime.ready;
      const handle = runtime.use(mapLibreBasemapPlugin({ createAdapter: () => backend }));
      await handle.ready;
      expect(backend.setView).toHaveBeenCalledOnce();
      local.update('move');
      expect(backend.setView).toHaveBeenCalledTimes(2);
      await handle.dispose();
      expect(backend.dispose).toHaveBeenCalledOnce();
      local.update('move');
      expect(backend.setView).toHaveBeenCalledTimes(2);
    } finally {
      await runtime.dispose();
    }
  });
  it('synchronizes two isolated maps and releases only its own resources', async () => {
    const a = instance(),
      b = instance();
    const first = provider(),
      second = provider();
    const owned = await attachBasemap(a.client, { createAdapter: () => first });
    const borrowed = await attachBasemap(b.client, { adapter: second });
    expect(mapLibreBasemapPlugin({ adapter: second }).inject).toEqual(['clientMap']);
    expect(a.container.children).toHaveLength(1);
    expect(b.container.children).toHaveLength(0);
    a.camera.center = [22, 30];
    a.update('move');
    a.update('resize');
    a.change({ type: 'epsg', coordinateSystem: 'EPSG:4326' });
    expect(first.resize).toHaveBeenCalledTimes(2);
    expect(first.setView.mock.lastCall?.[0].camera.center).toEqual([22, 30]);
    expect(second.setView).toHaveBeenCalledTimes(1);
    owned();
    owned();
    borrowed();
    a.update('move');
    b.update('resize');
    expect(first.dispose).toHaveBeenCalledOnce();
    expect(second.dispose).not.toHaveBeenCalled();
    expect(a.container.children).toHaveLength(0);
    expect(second.resize).toHaveBeenCalledOnce();
  });
  it('disposes a late factory result and leaves a host-owned element mounted', async () => {
    const { client, container } = instance();
    const host = document.createElement('div');
    container.appendChild(host);
    const adapter = provider();
    const controller = new AbortController();
    const attachment = attachBasemap(
      client,
      { host, createAdapter: async () => adapter },
      controller.signal,
    );
    controller.abort();
    await expect(attachment).rejects.toMatchObject({ name: 'AbortError' });
    expect(host.parentElement).toBe(container);
    expect(adapter.dispose).toHaveBeenCalledOnce();
    expect(adapter.setView).not.toHaveBeenCalled();
  });
  it('uses CSS world scale and reports unsupported display projections', () => {
    const view = {
      camera: { center: [0, 0] as [number, number], scale: 512 / (2 * Math.PI * 6378137) },
      extent: [0, 0, 1, 1] as const,
      crs: { type: 'epsg', coordinateSystem: 'EPSG:3857' } as const,
    };
    expect(basemapCamera(view).center).toEqual([0, 0]);
    expect(basemapCamera(view).zoom).toBeCloseTo(0, 12);
    expect(() =>
      basemapCamera({ ...view, crs: { type: 'unknown', coordinateSystem: null } }),
    ).toThrow(RangeError);
  });
});
