// @vitest-environment jsdom
import { composePresets, viewerPreset, rasterPlugin } from '@mapseekai/emap';
import { expect, describe, it, vi, beforeEach, afterEach } from 'vitest';
import { parseCRS } from '../../../src/domain/geo/crs/crs';
import { measureCoordinates } from '../../../src/engine/view/measure';
import { createViewer } from '../../../src/runtime/presets/viewer';
import { createWorkspace } from '../../../src/runtime/presets/headless';
import { rasterDisplayPlugin } from '../../../src/runtime/plugins/display/raster';
import {
  NavigationControl,
  StatusControl,
  ScaleControl,
  LayerControl,
  BasemapControl,
  HistoryControl,
  MeasureControl,
  EditToolbar,
  ToolControl,
} from '../../../src/ui/map-controls';
import { mapLibreBasemapPlugin } from '../../../src/runtime/plugins/basemap/plugin';
import type { MapInstance } from '../../../src/runtime/sdk/emap';
import {
  linkMaps,
  linkMapsPlugin,
  autoStylePlugin,
  measurePlugin,
} from '../../../src/runtime/plugins/display/plugin';

function client(width = 200, height = 100, crs = 'EPSG:4326') {
  const container = document.createElement('div');
  Object.defineProperty(container, 'clientWidth', { value: width });
  Object.defineProperty(container, 'clientHeight', { value: height });
  document.body.appendChild(container);
  return createViewer({
    container,
    crs,
    preset: composePresets(viewerPreset, { workspace: [rasterPlugin] }),
    renderer: 'canvas2d',
    autoResize: false,
  });
}

async function source(map: MapInstance, id: string, layerId: string) {
  await map.addSource(id, { type: 'vector', data: { type: 'Point', coordinates: [1, 1] } });
  map.addLayer({ id: layerId, type: 'circle', source: id, paint: { 'circle-radius': 7 } });
}

describe('explicit display composition', () => {
  it('limits generated styles to the importing map even when the source ID is reused', async () => {
    const workspace = await createWorkspace();
    const pane = () =>
      createViewer({
        container: document.createElement('div'),
        workspace,
        readOnly: false,
        plugins: [autoStylePlugin],
      });
    const first = await pane(),
      second = await pane();
    try {
      const input = { type: 'vector' as const, data: { type: 'Point', coordinates: [1, 1] } };
      await first.addSource('points', input);
      expect(first.getLayers()).toHaveLength(1);
      expect(second.getSources()).toHaveLength(1);
      expect(second.getLayers()).toHaveLength(0);
      first.removeLayer(first.getLayers()[0].id);
      await first.removeSource('points');
      await first.addSource('points', input);
      expect(first.getLayers()).toHaveLength(1);
      expect(second.getLayers()).toHaveLength(0);
    } finally {
      await Promise.all([first.dispose(), second.dispose()]);
      await workspace.dispose();
    }
  });
  it('releases references and the remaining tools when one provider throws during disposal', async () => {
    const workspace = await createWorkspace();
    const map = await createViewer({ container: document.createElement('div'), workspace });
    const deactivate = vi.fn();
    try {
      await workspace.addSource('places', {
        type: 'vector',
        data: { type: 'Point', coordinates: [0, 0] },
      });
      map.addLayer({ id: 'markers', type: 'circle', source: 'places' });
      map.tools.register({
        id: 'custom',
        cancel() {
          throw Error('cancel failed');
        },
      });
      map.tools.activate('custom');
      map.tools.register({ id: 'peer', mode: 'navigation', deactivate });
      map.tools.enable('peer');
      await map.dispose().catch(() => undefined);
      expect(deactivate).toHaveBeenCalledOnce();
      await workspace.removeSource('places');
      expect(workspace.hasSource('places')).toBe(false);
    } finally {
      await workspace.dispose();
    }
  });
  it('projects vector tile displays without native layer resolution and preserves newer pans', async () => {
    const map = await client();
    try {
      await map.addSource('roads', { type: 'vector-tile', tiles: ['/roads/{z}/{x}/{y}.pbf'] });
      map.addLayer({ id: 'streets', source: 'roads', type: 'line', 'source-layer': 'road' });
      const pending = map.setDisplayCRS('EPSG:3857');
      map.jumpTo({ center: [4, 4], scale: 125 });
      await expect(pending).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
      expect(map.getCenter()).toEqual([4, 4]);
      await map.setDisplayCRS('EPSG:3857');
      expect(map.getDisplayCRS().coordinateSystem).toBe('EPSG:3857');
      expect(map.getCenter()[0]).toBeCloseTo(445277.96, 1);
    } finally {
      await map.dispose();
    }
  });
  it('uses shared control styling and the public camera, removes subscriptions and preserves the source', async () => {
    const map = await client();
    const host = map.getContainer();
    const query = (selector: string) => {
      const node = host.querySelector<HTMLElement>(selector);
      if (!node) throw new Error('Missing control ' + selector);
      return node;
    };
    const navigation = new NavigationControl(),
      status = new StatusControl({ alignment: 'right' }),
      scale = new ScaleControl(),
      layers = new LayerControl();
    try {
      await source(map, 'points', 'stations');
      map
        .addControl(navigation, 'top-left')
        .addControl(status)
        .addControl(scale)
        .addControl(layers);
      expect(query('.emap-ctrl-top-left .emap-ctrl-zoom-in').getAttribute('aria-label')).toBe(
        'Zoom In',
      );
      const before = map.getCamera();
      query('.emap-ctrl-zoom-in').click();
      expect(map.getCamera().scale).toBeCloseTo(before.scale * 2);
      query('.emap-ctrl-zoom-out').click();
      expect(map.getCamera().scale).toBeCloseTo(before.scale);
      expect(query('.emap-scale-labels').textContent).toMatch(/m/);
      expect(query('.emap-status-epsg').textContent).toBe('EPSG:4326');
      map.jumpTo({ center: [3, 7], scale: 10 });
      const position = query('.emap-status-mousepos');
      host.dispatchEvent(new MouseEvent('pointermove', { clientX: 100, clientY: 50 }));
      expect(position.textContent).toBe('3.0000, 7.0000');
      map.removeControl(status);
      host.dispatchEvent(new MouseEvent('pointermove', { clientX: 0, clientY: 0 }));
      expect(position.textContent).toBe('3.0000, 7.0000');
      query('.emap-ctrl-layers').click();
      query('.emap-layer-panel input').click();
      expect(map.getLayer('stations')?.layout?.visibility).toBe('none');
      map.setLayerVisibility('stations', true);
      expect(query('.emap-layer-panel input')).toMatchObject({ checked: true });
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      expect(query('.emap-layer-panel').hidden).toBe(true);
      map.removeControl(layers).removeControl(navigation).removeControl(scale);
      expect(host.querySelector('.emap-ctrl')).toBeNull();
      map.addControl(navigation).removeControl(navigation);
    } finally {
      await map.dispose();
    }
  });
  it('tracks provider visibility across camera motion and releases one borrowed adapter', async () => {
    const map = await client();
    try {
      const adapter = { setView: vi.fn(), resize: vi.fn(), setVisible: vi.fn(), dispose: vi.fn() };
      const installed = map.use(mapLibreBasemapPlugin({ adapter }));
      await installed.ready;
      const control = new BasemapControl();
      map.addControl(control);
      const host = map.getContainer();
      host.querySelector<HTMLButtonElement>('.emap-ctrl-basemap')?.click();
      const checkbox = host.querySelector<HTMLInputElement>('[value="none"]');
      expect(checkbox).toBeTruthy();
      checkbox?.click();
      expect(adapter.setVisible).toHaveBeenLastCalledWith(false);
      map.jumpTo({ center: [2, 3], scale: 4 });
      expect(adapter.setVisible).toHaveBeenLastCalledWith(false);
      host.querySelector<HTMLInputElement>('[value="provider"]')?.click();
      expect(adapter.setVisible).toHaveBeenLastCalledWith(true);
      map.removeControl(control);
      await installed.dispose();
      expect(adapter.dispose).not.toHaveBeenCalled();
    } finally {
      await map.dispose();
    }
  });
  it('activates only installed tools and tears down a toolbar without cancelling another tool', async () => {
    const map = await client();
    const host = map.getContainer();
    try {
      const measure = map.use(measurePlugin);
      await measure.ready;
      const length = new MeasureControl({ mode: 'length' });
      const editor = new EditToolbar();
      const history = new HistoryControl();
      const other = new ToolControl({ tool: 'measure-area', title: 'Area', icon: 'measure-area' });
      map.addControl(length).addControl(other).addControl(history).addControl(editor);
      expect(host.querySelector('.emap-ctrl-vertex')).toMatchObject({ disabled: true });
      expect(host.querySelector('.emap-ctrl-undo')).toMatchObject({ disabled: true });
      host.querySelector<HTMLButtonElement>('.emap-ctrl-measure-distance')?.click();
      expect(map.tools.active()).toBe('measure-distance');
      host.querySelector<HTMLButtonElement>('.emap-ctrl-measure-area')?.click();
      map.removeControl(length);
      expect(map.tools.active()).toBe('measure-area');
      map.removeControl(other);
      expect(map.tools.active()).toBeUndefined();
      await measure.dispose();
    } finally {
      await map.dispose();
    }
    expect(host.querySelector('.emap-ctrl')).toBeNull();
  });
  it('keeps raster controls local and returns detached references, borrowed samples and display extents', async () => {
    const map = await client();
    const dispose = vi.fn();
    const data = {
      metadata: {
        crs: 'EPSG:4326',
        origin: [0, 2],
        resolution: [1, -1],
        bounds: [0, 0, 2, 2],
        filename: 'elev.tif',
        fileSize: 4,
        lastModified: 11,
        noData: null,
        alphaBand: null,
        bigTiff: false,
        levels: [
          {
            id: 0,
            width: 2,
            height: 2,
            tileWidth: 2,
            tileHeight: 2,
            samples: 1,
            bits: [8],
            formats: [1],
            photometric: 1,
            subfileType: 0,
          },
        ],
      },
      readWindow: vi.fn(),
      dispose,
      toReference: () => ({
        kind: 'raster',
        storage: 'external-file',
        filename: 'elev.tif',
        fileSize: 4,
        lastModified: 11,
        crs: 'EPSG:4326',
        format: 'geotiff',
      }),
    };
    try {
      if (!map.services.has('raster')) await map.use(rasterDisplayPlugin).ready;
      await map.addSource('elevation', { type: 'raster', data });
      map.addLayer({ type: 'raster', id: 'height', source: 'elevation' });
      const prior = map.getCamera();
      await expect(
        map.setDisplayCRS('+proj=utm +zone=31 +datum=WGS84 +units=m +no_defs'),
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_CRS' });
      expect(map.getCamera()).toEqual(prior);
      expect(map.getDisplayCRS().coordinateSystem).toBe('EPSG:4326');
      map.raster.setStyle('height', { opacity: 0.4 });
      expect(map.raster.getLayers()[0].paint?.opacity).toBe(0.4);
      expect(() => map.raster.setStyle('height', { bands: [1] })).toThrow();
      expect(map.raster.getLayers()[0].paint?.opacity).toBe(0.4);
      await expect(map.raster.getBounds('height')).resolves.toEqual([0, 0, 2, 2]);
      expect(map.raster.toReferences()[0]).toMatchObject({ filename: 'elev.tif' });
      expect(map.raster.getStats()).toMatchObject({ cachedBytes: 0, presentedTiles: 0 });
      await map.raster.remove('height');
      expect(map.raster.getLayers()).toHaveLength(0);
      expect(map.hasSource('elevation')).toBe(true);
      expect(dispose).not.toHaveBeenCalled();
      await map.removeSource('elevation');
    } finally {
      await map.dispose();
    }
    expect(dispose).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() =>
      Object.assign(Object.create(null), {
        resetTransform: vi.fn(),
        clearRect: vi.fn(),
        save: vi.fn(),
        restore: vi.fn(),
        setTransform: vi.fn(),
      }),
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });
  it('measures independently of mutation, selection and command history', async () => {
    const map = await client();
    try {
      expect(map.services.has('measure')).toBe(false);
      expect(map.workspace.services.has('mutation')).toBe(false);
      const plugin = map.use(measurePlugin);
      await plugin.ready;
      map.tools.activate('measure-distance');
      map.measure.add([0, 0]);
      map.measure.add([1, 0]);
      expect(map.measure.get().distance).toBeCloseTo(111319.490793, 3);
      map.measure.add([1, 1]);
      expect(map.measure.finish().area).toBeCloseTo(6154854786.72, 1);
      expect(await map.measure.canSave('roads')).toBe(false);
      await expect(map.measure.save('roads')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      map.tools.activate('measure-area');
      expect(map.measure.get().coordinates).toEqual([]);
      map.measure.add([0, 0]);
      map.tools.cancel();
      expect(map.measure.get().coordinates).toEqual([]);
      expect(map.tools.enabled('pan')).toBe(true);
      expect(map.tools.active()).toBeUndefined();
      const host = map.getContainer();
      await plugin.dispose();
      expect(host.querySelectorAll('canvas')).toHaveLength(1);
      expect(map.tools.list()).not.toContain('measure-distance');
      expect(map.services.has('measure')).toBe(false);
    } finally {
      await map.dispose();
    }
  });
  it('does not report degrees, unknown units or web-mercator distortion as planar metres', () => {
    expect(
      measureCoordinates(
        [
          [0, 0],
          [3, 4],
          [3, 0],
        ],
        { type: 'unknown', coordinateSystem: null },
      ),
    ).toMatchObject({ area: 6, distance: 9, unit: 'map' });
    expect(
      measureCoordinates(
        [
          [0, 0],
          [1, 0],
        ],
        parseCRS('EPSG:4326'),
      ).distance,
    ).toBeCloseTo(111319.49, 2);
    expect(
      measureCoordinates(
        [
          [0, 0],
          [111319.4908, 0],
        ],
        parseCRS('EPSG:3857'),
      ).distance,
    ).toBeCloseTo(111319.49, 2);
    expect(() => measureCoordinates([[NaN, 0]], parseCRS('EPSG:4326'))).toThrow();
  });
  it('links cameras without echoing moves or letting a reused scope receive old messages', async () => {
    const a = await client(),
      b = await client(100, 100),
      events = vi.fn(),
      errors = vi.fn();
    try {
      const before = b.getCamera();
      a.on('move', events);
      const stop = linkMaps(a, b, { camera: true, bidirectional: true, onError: errors });
      expect(b.getCamera()).toEqual(before);
      a.jumpTo({ center: [0, 2], scale: 10 });
      expect(b.getCenter()).toEqual([0, 2]);
      expect(b.getCamera().scale).toBeCloseTo(5, 5);
      expect(events).toHaveBeenCalledOnce();
      b.jumpTo({ center: [20, 5], scale: 2 });
      expect(a.getCenter()).toEqual([20, 5]);
      expect(errors).not.toHaveBeenCalled();
      stop();
      stop();
      b.jumpTo({ center: [30, 4], scale: 2 });
      expect(a.getCenter()).toEqual([20, 5]);
    } finally {
      await Promise.all([a.dispose(), b.dispose()]);
    }
  });
  it('projects the native center and extent and discards a delayed result when the target closes', async () => {
    const a = await client(),
      b = await client(100, 100, 'EPSG:3857');
    const report = vi.fn();
    try {
      const connection = a.use(linkMapsPlugin({ target: b, camera: true, onError: report }));
      await connection.ready;
      a.jumpTo({ center: [0, 1], scale: 50 });
      a.jumpTo({ center: [2, 4], scale: 20 });
      await vi.waitFor(() => expect(b.getCenter()[0]).toBeCloseTo(222638.981586, 3));
      expect(b.getCenter()[1]).toBeCloseTo(445640.109656, 3);
      expect(b.getCamera().scale).toBeGreaterThan(0);
      await b.dispose();
      a.jumpTo({ center: [0, 0], scale: 10 });
      expect(report).not.toHaveBeenCalled();
      await connection.dispose();
    } finally {
      await Promise.all([a.dispose(), b.dispose()]);
    }
  });
  it('preserves the receiving pane on an unknown CRS and stops a pending projection when the target is replaced', async () => {
    const left = await client();
    const right = await client(240, 150, 'EPSG:3857');
    const replacement = await client(240, 150, 'EPSG:3857');
    const errors = vi.fn();
    const moves = vi.fn();
    try {
      const disconnect = linkMaps(left, right, {
        camera: true,
        bidirectional: true,
        onError: errors,
      });
      const initial = right.getCamera();
      const read = vi
        .spyOn(right, 'getDisplayCRS')
        .mockReturnValueOnce({ type: 'unknown', coordinateSystem: null });
      left.jumpTo({ center: [5, 7], scale: 40 });
      await vi.waitFor(() => expect(errors).toHaveBeenCalledOnce());
      expect(right.getCamera()).toEqual(initial);
      read.mockRestore();
      right.on('move', moves);
      left.jumpTo({ center: [2, 4], scale: 60 });
      await right.dispose();
      expect(moves).not.toHaveBeenCalled();
      disconnect();
      const fresh = replacement.getCamera();
      left.jumpTo({ center: [6, 7], scale: 10 });
      expect(replacement.getCamera()).toEqual(fresh);
      const stop = linkMaps(left, replacement, {
        camera: true,
        bidirectional: true,
        onError: errors,
      });
      left.jumpTo({ center: [2, 4], scale: 20 });
      await vi.waitFor(() => expect(replacement.getCenter()[0]).toBeCloseTo(222638.981586, 3));
      const [west, south, east, north] = replacement.getExtent();
      const [x0, y0, x1, y1] = left.getExtent();
      for (const [x, y] of [
        [x0, y0],
        [x1, y1],
      ] as const) {
        const px = (x * 20037508.342789244) / 180;
        const py = 6378137 * Math.log(Math.tan(Math.PI / 4 + (y * Math.PI) / 360));
        expect(px).toBeGreaterThanOrEqual(west - 1e-6);
        expect(px).toBeLessThanOrEqual(east + 1e-6);
        expect(py).toBeGreaterThanOrEqual(south - 1e-6);
        expect(py).toBeLessThanOrEqual(north + 1e-6);
      }
      expect(errors).toHaveBeenCalledOnce();
      stop();
    } finally {
      await Promise.all([left.dispose(), right.dispose(), replacement.dispose()]);
    }
  });

  it('links only paired style properties and retains the target native source', async () => {
    const a = await client(),
      b = await client();
    try {
      await source(a, 'roads', 'line');
      await source(b, 'addresses', 'line');
      await source(a, 'third', 'unpaired');
      await source(b, 'fourth', 'unpaired');
      const target = b.getLayer('line');
      const detach = linkMaps(a, b, { styles: [['line', 'line']], bidirectional: true });
      a.setPaintProperty('line', 'circle-radius', 11);
      expect(b.getLayer('line')).toMatchObject({ ...target, paint: { 'circle-radius': 11 } });
      b.setPaintProperty('line', 'circle-radius', 5);
      expect(a.getLayer('line')?.source).toBe('roads');
      expect(a.getLayer('line')?.paint).toMatchObject({ 'circle-radius': 5 });
      b.setPaintProperty('unpaired', 'circle-radius', 99);
      expect(a.getLayer('unpaired')?.paint).toMatchObject({ 'circle-radius': 7 });
      detach();
      a.setPaintProperty('line', 'circle-radius', 9);
      expect(b.getLayer('line')?.paint).toMatchObject({ 'circle-radius': 5 });
    } finally {
      await Promise.all([a.dispose(), b.dispose()]);
    }
  });
  it('respects explicit styles and never resurrects deleted generated layers', async () => {
    const map = await client();
    try {
      await source(map, 'stations', 'custom');
      const plugin = map.use(autoStylePlugin);
      await plugin.ready;
      expect(map.getLayers().map((layer) => layer.id)).toEqual(['custom']);
      await map.addSource('rivers', {
        type: 'vector',
        data: {
          type: 'LineString',
          coordinates: [
            [0, 0],
            [1, 1],
          ],
        },
      });
      const layer = map.getLayers()[1];
      expect(layer).toMatchObject({ source: 'rivers', type: 'line' });
      map.removeLayer(layer.id);
      await map.addSource('zones', {
        type: 'vector',
        data: {
          type: 'Polygon',
          coordinates: [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 0],
            ],
          ],
        },
      });
      expect(map.getLayers().map((entry) => entry.source)).toEqual(['stations', 'zones']);
      await plugin.dispose();
      await map.addSource('events', {
        type: 'vector',
        data: { type: 'Point', coordinates: [1, 1] },
      });
      expect(map.getLayers()).toHaveLength(2);
    } finally {
      await map.dispose();
    }
  });
});
