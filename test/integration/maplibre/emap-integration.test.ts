// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createViewer, type MapInstance } from '../../../src/runtime/presets/viewer';
import { createWorkspace } from '../../../src/runtime/presets/headless';
import { mapLibreBasemapPlugin } from '../../../src/runtime/plugins/basemap/plugin';
import {
  createMapLibreServiceManager,
  type MapLibreServiceHost,
} from '../../../src/integrations/maplibre/maplibre-service-manager';
import type { MapLibreService } from '../../../src/integrations/maplibre/maplibre-service';
const peer = vi.hoisted(() => ({
  load: vi.fn(),
  open: vi.fn(),
  jumpTo: vi.fn(),
  resize: vi.fn(),
  remove: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
}));
vi.mock('maplibre-gl', () => {
  peer.load();
  return {
    Map: class {
      constructor(options: unknown) {
        peer.open(options);
      }
      jumpTo = peer.jumpTo;
      resize = peer.resize;
      remove = peer.remove;
      on = peer.on;
      off = peer.off;
    },
  };
});
function container() {
  const div = document.createElement('div');
  Object.defineProperties(div, { clientWidth: { value: 400 }, clientHeight: { value: 300 } });
  document.body.append(div);
  return div;
}
function serviceHost(): MapLibreServiceHost {
  const node = container();
  return {
    getCanvasContainer: () => node,
    getCRS: () => 'EPSG:3857',
    reproject: vi.fn(),
    getCenter: () => [0, 0],
    getZoom: () => 4,
    on: vi.fn(),
    off: vi.fn(),
  };
}
function adapter() {
  return { setView: vi.fn(), resize: vi.fn(), setVisible: vi.fn(), dispose: vi.fn() };
}
const maps: MapInstance[] = [];
async function viewer() {
  const map = await createViewer({ container: container(), autoResize: false, crs: 'EPSG:4326' });
  maps.push(map);
  return map;
}
beforeEach(() => {
  const api: { getContext(kind: string): unknown } = HTMLCanvasElement.prototype;
  vi.spyOn(api, 'getContext').mockReturnValue({ setTransform: vi.fn(), clearRect: vi.fn() });
});
afterEach(async () => {
  await Promise.allSettled(maps.splice(0).map((map) => map.dispose()));
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
const inactiveOverlay = {
  id: 'roads',
  name: 'Roads',
  role: 'overlay',
  sources: {
    roads: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
  },
  layers: [{ id: 'roads', type: 'line', source: 'roads' }],
} satisfies MapLibreService;
const basemap = {
  id: 'base',
  name: 'Base',
  role: 'basemap',
  style: { version: 8, sources: {}, layers: [] },
} satisfies MapLibreService;

describe('optional MapLibre ownership on a native viewer', () => {
  it('keeps an unconfigured viewer free of MapLibre state and the peer module', async () => {
    const map = await viewer();
    expect(map.services.has('basemap')).toBe(false);
    expect(map.getContainer().querySelector('.emap-basemap')).toBeNull();
    expect(peer.load).not.toHaveBeenCalled();
    expect(peer.open).not.toHaveBeenCalled();
  });
  it('initializes a configured view exactly once, routes native errors and releases its listener on removal', async () => {
    const map = await viewer(),
      onError = vi.fn();
    const plugin = map.use(mapLibreBasemapPlugin({ style: basemap.style, onError }));
    await plugin.ready;
    expect(peer.open).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        style: basemap.style,
        interactive: false,
        trackResize: false,
        container: map.getContainer().firstElementChild,
      }),
    );
    const visibility = map.services.require('basemap');
    expect(map.services.require('basemap')).toBe(visibility);
    const event = peer.on.mock.calls[0][1];
    event({ error: { message: 'offline' } });
    expect(onError).toHaveBeenCalledExactlyOnceWith(new Error('offline'));
    map.jumpTo({ center: [5, 10], scale: 4 });
    expect(peer.jumpTo).toHaveBeenLastCalledWith(
      expect.objectContaining({ center: [5, 10], bearing: 0, pitch: 0 }),
    );
    const moves = peer.jumpTo.mock.calls.length;
    visibility.setVisible(false);
    map.jumpTo({ center: [4, 8], scale: 6 });
    expect(map.getContainer().querySelector<HTMLElement>('.emap-basemap')!.hidden).toBe(true);
    expect(peer.jumpTo).toHaveBeenCalledTimes(moves);
    visibility.setVisible(true);
    expect(peer.jumpTo).toHaveBeenLastCalledWith(expect.objectContaining({ center: [4, 8] }));
    expect(peer.open).toHaveBeenCalledOnce();
    await plugin.dispose();
    await map.dispose();
    expect(peer.off).toHaveBeenCalledExactlyOnceWith('error', event);
    expect(peer.remove).toHaveBeenCalledOnce();
    expect(map.getContainer().childElementCount).toBe(0);
  });
  it.each([false, true])(
    'unregisters camera hooks and visibility when unloading a borrowed=%s adapter',
    async (borrowed) => {
      const map = await viewer(),
        backend = adapter(),
        host = container();
      const plugin = map.use(
        mapLibreBasemapPlugin(
          borrowed ? { adapter: backend, host } : { createAdapter: () => backend },
        ),
      );
      await plugin.ready;
      const service = map.services.require('basemap'),
        changed = vi.fn();
      service.onChange(changed);
      service.setVisible(false);
      expect(changed).toHaveBeenCalledOnce();
      await plugin.dispose();
      const syncs = backend.setView.mock.calls.length;
      expect(() => service.setVisible(true)).toThrow('expired');
      map.jumpTo({ center: [1, 2], scale: 4 });
      expect(backend.setView).toHaveBeenCalledTimes(syncs);
      expect(backend.dispose).toHaveBeenCalledTimes(borrowed ? 0 : 1);
      expect(changed).toHaveBeenCalledOnce();
      expect(map.services.has('basemap')).toBe(false);
      expect(host.isConnected).toBe(true);
      await map.dispose();
      expect(backend.dispose).toHaveBeenCalledTimes(borrowed ? 0 : 1);
    },
  );
  it('releases a failed initialization before the next plugin attaches', async () => {
    const map = await viewer();
    const failed = map.use(
      mapLibreBasemapPlugin({
        createAdapter: () => {
          throw new Error('cannot mount');
        },
      }),
    );
    await expect(failed.ready).rejects.toThrow();
    expect(map.services.has('basemap')).toBe(false);
    expect(map.getContainer().querySelector('.emap-basemap')).toBeNull();
    const next = adapter();
    await map.use(mapLibreBasemapPlugin({ createAdapter: () => next })).ready;
    expect(next.setView).toHaveBeenCalledOnce();
  });
  it('cleans the physical canvas, adapter and remaining controls exactly once even after a control fails', async () => {
    const map = await viewer(),
      backend = adapter();
    await map.use(mapLibreBasemapPlugin({ createAdapter: () => backend })).ready;
    const canvas = map.getContainer().querySelector('canvas')!;
    const off = vi.fn();
    for (const onRemove of [
      () => {
        throw new Error('control cleanup');
      },
      off,
    ]) {
      map.addControl({ onAdd: () => document.createElement('div'), onRemove });
    }
    const close = map.dispose();
    const late = { onAdd: vi.fn(() => document.createElement('div')), onRemove: vi.fn() };
    expect(() => map.addControl(late)).toThrow();
    expect(late.onAdd).not.toHaveBeenCalled();
    expect(map.dispose()).toBe(close);
    await expect(close).rejects.toThrow();
    expect(off).toHaveBeenCalledOnce();
    expect(backend.dispose).toHaveBeenCalledOnce();
    expect(canvas.isConnected).toBe(false);
    expect(canvas.width).toBe(0);
    expect(map.getContainer().childElementCount).toBe(0);
  });
  it('preserves a borrowed workspace through partial startup failure and detaches the map DOM', async () => {
    const workspace = await createWorkspace(),
      host = container();
    try {
      await expect(
        createViewer({
          workspace,
          container: host,
          autoResize: false,
          plugins: [mapLibreBasemapPlugin({ adapter: adapter(), style: basemap.style })],
        }),
      ).rejects.toThrow();
      expect(host.childElementCount).toBe(0);
      await workspace.addSource('recover', {
        type: 'vector',
        data: { type: 'Point', coordinates: [2, 3] },
      });
      expect(workspace.hasSource('recover')).toBe(true);
    } finally {
      await workspace.dispose();
    }
  });
});

describe('independent MapLibre catalog', () => {
  it.each([{ services: [] }, { services: [inactiveOverlay] }])(
    'registers $services without eagerly constructing the native peer',
    async ({ services }) => {
      const load = vi.fn(async () => import('maplibre-gl'));
      const manager = createMapLibreServiceManager(serviceHost(), { services }, load);
      try {
        await manager.initialize();
        expect(manager.getMapLibreMap()).toBeNull();
        expect(manager.getServices()).toEqual(services);
        expect(load).not.toHaveBeenCalled();
      } finally {
        manager.destroy();
      }
    },
  );
  it('coalesces the default style and visible overlays, retaining failure state for late subscribers', async () => {
    const failed = new Error('native setup failed');
    const load = vi.fn(async () => {
      throw failed;
    });
    const manager = createMapLibreServiceManager(
      serviceHost(),
      { services: [basemap, { ...inactiveOverlay, visible: true }], defaultBasemap: 'base' },
      load,
    );
    try {
      const current = manager.initialize();
      expect(manager.initialize()).toBe(current);
      await expect(current).rejects.toThrow('native setup failed');
      expect(load).toHaveBeenCalledOnce();
      const late = vi.fn();
      manager.on('error', late);
      for (const id of ['base', 'roads'])
        expect(manager.getServiceState(id)).toMatchObject({
          status: 'error',
          active: id === 'roads',
          error: { message: failed.message },
        });
      expect(late).not.toHaveBeenCalled();
      expect(manager.getMapLibreMap()).toBeNull();
      expect(manager.getServices()).toHaveLength(2);
    } finally {
      manager.destroy();
      manager.destroy();
    }
  });
  it('validates duplicate services and the default identity before taking a host subscription', () => {
    const host = serviceHost();
    expect(() => createMapLibreServiceManager(host, { services: [basemap, basemap] })).toThrow();
    expect(() =>
      createMapLibreServiceManager(host, { services: [inactiveOverlay], defaultBasemap: 'roads' }),
    ).toThrow();
    expect(host.on).not.toHaveBeenCalled();
  });
});
