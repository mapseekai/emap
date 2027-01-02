import type { StyleSpecification } from 'maplibre-gl';
import type { BasemapAdapter, BasemapView, BasemapVisibility } from '../../domain/style/basemap';
import type { CRS } from '../../domain/geo/crs/crs';
import type { CameraState } from '../../domain/snapshots/map';
import type { Extent } from '../../domain/style/view';

/** Map-local view API. Geometry stores, editor state and device handles are not part of this port. */
export interface BasemapClient {
  getContainer(): HTMLElement;
  getDisplayCRS(): CRS;
  getCamera(): CameraState;
  getExtent(): Extent;
  on(name: 'move' | 'resize' | 'crs', listener: () => void): () => void;
}

/** No network request is made for the default empty style. */
export interface MapLibreBasemapOptions {
  style?: string | StyleSpecification;
  host?: HTMLElement;
  adapter?: BasemapAdapter;
  createAdapter?: (
    host: HTMLElement,
    signal: AbortSignal,
  ) => BasemapAdapter | Promise<BasemapAdapter>;
  project?: (view: BasemapView) => { center: [number, number]; zoom: number };
  onError?: (error: Error) => void;
}

const CIRCUMFERENCE = 2 * Math.PI * 6378137;
const MAX_LAT = 85.0511287798066;

/** Computes a north-up mercator camera using a 512 CSS pixel world at zoom zero. */
export function basemapCamera({ camera, crs }: BasemapView) {
  const [x, y] = camera.center;
  if (![x, y, camera.scale].every(Number.isFinite) || camera.scale <= 0)
    throw new RangeError('Invalid basemap camera');
  const code = crs.coordinateSystem;
  const projected = code === 'EPSG:3857';
  if (!projected && code !== 'EPSG:4326' && code !== 'EPSG:4490')
    throw new RangeError(
      'MapLibre needs a Mercator or longitude/latitude display CRS, or a custom camera projection',
    );
  const lon = projected ? (x * 360) / CIRCUMFERENCE : x;
  const lat = projected ? (Math.atan(Math.sinh(y / 6378137)) * 180) / Math.PI : y;
  const center: [number, number] = [lon, Math.max(-MAX_LAT, Math.min(MAX_LAT, lat))];
  return { center, zoom: Math.log2((camera.scale * (projected ? CIRCUMFERENCE : 360)) / 512) };
}

async function createAdapter(
  host: HTMLElement,
  options: MapLibreBasemapOptions,
  signal: AbortSignal,
): Promise<BasemapAdapter> {
  if (options.createAdapter) return options.createAdapter(host, signal);
  const { Map } = await import('maplibre-gl');
  signal.throwIfAborted();
  const map = new Map({
    container: host,
    style: options.style ?? { version: 8, sources: {}, layers: [] },
    interactive: false,
    trackResize: false,
    attributionControl: false,
    minZoom: -2,
    maxZoom: 24,
    fadeDuration: 0,
  });
  const project = options.project ?? basemapCamera;
  const onError = (event: { error: { message: string } }) =>
    options.onError?.(new Error(event.error.message));
  if (options.onError) map.on('error', onError);
  return {
    setView(view) {
      map.jumpTo({ ...project(view), bearing: 0, pitch: 0 });
    },
    resize() {
      map.resize();
    },
    dispose() {
      map.off('error', onError);
      map.remove();
    },
  };
}

export async function attachBasemap(
  client: BasemapClient,
  options: MapLibreBasemapOptions,
  signal?: AbortSignal,
  expose?: (service: BasemapVisibility) => void,
): Promise<() => void> {
  if (options.adapter && options.createAdapter)
    throw new TypeError('Choose a borrowed adapter or a factory');
  if (options.adapter && options.style !== undefined)
    throw new TypeError('A borrowed adapter controls its own style');
  signal?.throwIfAborted();
  const container = client.getContainer();
  const host = options.host ?? container.ownerDocument.createElement('div');
  const ownedHost = !options.host && !options.adapter;
  if (ownedHost) {
    host.className = 'emap-basemap';
    host.style.cssText = 'position:absolute;inset:0;pointer-events:none;overflow:hidden;';
    container.prepend(host);
  }
  const lifetime = new AbortController();
  const detach: Array<() => void> = [];
  let adapter: BasemapAdapter | undefined;
  let closed = false;
  const dispose = () => {
    if (closed) return;
    closed = true;
    lifetime.abort();
    signal?.removeEventListener('abort', dispose);
    try {
      for (const off of detach.splice(0)) off();
    } finally {
      try {
        if (!options.adapter) adapter?.dispose?.();
      } finally {
        if (ownedHost) host.remove();
      }
    }
  };
  signal?.addEventListener('abort', dispose, { once: true });
  try {
    const backend = options.adapter ?? (await createAdapter(host, options, lifetime.signal));
    if (closed) {
      if (!options.adapter) backend.dispose?.();
      lifetime.signal.throwIfAborted();
    }
    adapter = backend;
    const listeners = new Set<() => void>();
    detach.push(() => listeners.clear());
    let visible = true;
    const sync = () => {
      if (closed) return;
      if (!visible) {
        if (ownedHost) host.hidden = true;
        backend.setVisible?.(false);
        return;
      }
      try {
        const extent = client.getExtent();
        if (!extent.every(Number.isFinite) || extent[2] <= extent[0] || extent[3] <= extent[1])
          return;
        backend.setView({ crs: client.getDisplayCRS(), camera: client.getCamera(), extent });
        if (ownedHost) host.hidden = false;
        backend.setVisible?.(true);
      } catch (error) {
        if (ownedHost) host.hidden = true;
        backend.setVisible?.(false);
        if (!options.onError) throw error;
        options.onError(error instanceof Error ? error : new Error(String(error)));
      }
    };
    const resize = () => {
      if (closed) return;
      const parent = options.host ?? container;
      const rect = parent.getBoundingClientRect();
      backend.resize(parent.clientWidth || rect.width, parent.clientHeight || rect.height);
      sync();
    };
    detach.push(client.on('move', sync));
    detach.push(client.on('resize', resize));
    detach.push(client.on('crs', sync));
    resize();
    if (!closed && (ownedHost || backend.setVisible))
      expose?.({
        isVisible: () => visible,
        setVisible(next: boolean) {
          if (closed || next === visible) return;
          visible = next;
          if (ownedHost) host.hidden = !next;
          if (next) resize();
          else sync();
          for (const listener of listeners) listener();
        },
        onChange(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      });
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}
