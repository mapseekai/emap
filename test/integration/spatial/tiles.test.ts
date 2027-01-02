// @vitest-environment jsdom
import { PbfWriter } from 'pbf';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { createViewer } from '../../../src/runtime/presets/viewer';
import { decodeVectorTile } from '../../../src/integrations/maplibre/vector-tile';
import { LayerControl, BasemapControl } from '../../../src/ui/map-controls';
import { DatasetSpatialIndex } from '../../../src/engine/query/spatial/dataset-index';

function mvt(type: number, geometry: number[]) {
  const writer = new PbfWriter();
  writer.writeMessage(
    3,
    (kind, pbf) => {
      pbf.writeVarintField(15, 2);
      pbf.writeStringField(1, 'roads');
      pbf.writeVarintField(5, 256);
      pbf.writeMessage(
        2,
        (type, feature) => {
          feature.writePackedVarint(2, [0, 0]);
          feature.writeVarintField(3, type);
          feature.writePackedVarint(4, geometry);
        },
        kind,
      );
      pbf.writeStringField(3, 'class');
      pbf.writeMessage(4, (_, value) => value.writeStringField(1, 'primary'), 0);
    },
    type,
  );
  return new Uint8Array(writer.finish());
}
const spec = {
  id: 'streets',
  source: 'test',
  'source-layer': 'roads',
  type: 'line',
  filter: ['==', ['get', 'class'], 'primary'],
  paint: { 'line-color': '#693ad2', 'line-width': 4 },
} as const;

describe('tile display in the real viewer', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });
  const moveTo = vi.fn(),
    lineTo = vi.fn(),
    stroke = vi.fn(),
    drawImage = vi.fn(),
    close = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() =>
      Object.assign(Object.create(null), {
        save: vi.fn(),
        restore: vi.fn(),
        clearRect: vi.fn(),
        setTransform: vi.fn(),
        clip: vi.fn(),
        rect: vi.fn(),
        setLineDash: vi.fn(),
        beginPath: vi.fn(),
        moveTo,
        lineTo,
        stroke,
        drawImage,
      }),
    );
  });
  it('preserves native attributes and directed path vertices and rejects malformed command streams', () => {
    const view = decodeVectorTile(mvt(2, [9, 0, 0, 10, 512, 512]), spec, (x, y) => [x, 1 - y]);
    const layer = view?.layers[0];
    if (!view || !layer) throw new Error('No decoded line');
    expect(layer.data?.getRecordAt(0)?.class).toBe('primary');
    const index = new DatasetSpatialIndex(view);
    try {
      expect(index.pick(layer, 0.5, 0.5, 0)).toHaveLength(1);
      expect(decodeVectorTile(mvt(1, [9, 0, 0]), spec, (x, y) => [x, y])).toBeUndefined();
      expect(() => decodeVectorTile(mvt(2, [9, 0, 0, 9, 15]), spec, (x, y) => [x, y])).toThrow();
      expect(() => decodeVectorTile(mvt(2, [10, 0, 0]), spec, (x, y) => [x, y])).toThrow();
      expect(() =>
        decodeVectorTile(
          mvt(3, [9, 0, 0, 18, 512, 0, 0, 512]),
          { ...spec, type: 'fill' },
          (x, y) => [x, y],
        ),
      ).toThrow();
    } finally {
      index.dispose();
    }
  });
  it('opens XYZ and MVT sources in stack order, switches the raster layer and reuses MVT bytes on camera change', async () => {
    const response = vi.fn(
      async (url: string) =>
        new Response(
          url.includes('pbf') ? mvt(2, [9, 128, 128, 10, 256, 256]) : new Uint8Array([51]),
        ),
    );
    vi.stubGlobal('fetch', response);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 256, height: 256, close })),
    );
    const container = document.createElement('div');
    Object.defineProperty(container, 'clientWidth', { value: 256 });
    Object.defineProperty(container, 'clientHeight', { value: 256 });
    document.body.appendChild(container);
    const edge = Math.PI * 6378137;
    const map = await createViewer({
      container,
      renderer: 'canvas2d',
      crs: 'EPSG:3857',
      extent: [-edge, -edge, edge, edge],
      autoResize: false,
    });
    const errors = vi.fn();
    try {
      map.on('error', errors);
      await map.addSource('background', {
        type: 'raster-tile',
        tiles: ['/base/{z}/{x}/{y}.png'],
        options: { minzoom: 0, maxzoom: 0 },
      });
      await map.addSource('test', {
        type: 'vector-tile',
        tiles: ['/roads/{z}/{x}/{y}.pbf'],
        options: { minzoom: 0, maxzoom: 0 },
      });
      map.addLayer({ id: 'base', source: 'background', type: 'raster' });
      map.addLayer(spec);
      await vi.waitFor(() => expect(drawImage.mock.calls.length).toBeGreaterThanOrEqual(3));
      expect(response.mock.calls.map(([url]) => url).sort()).toEqual([
        '/base/0/0/0.png',
        '/roads/0/0/0.pbf',
      ]);
      expect(close).toHaveBeenCalledOnce();
      expect(moveTo).toHaveBeenCalled();
      expect(lineTo).toHaveBeenCalled();
      expect(stroke).toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
      map.addControl(new BasemapControl()).addControl(new LayerControl());
      container.querySelector<HTMLButtonElement>('.emap-ctrl-basemap')?.click();
      container.querySelector<HTMLInputElement>('input[value="none"]')?.click();
      expect(map.getLayer('base')?.layout?.visibility).toBe('none');
      expect(map.getLayer('streets')?.layout?.visibility).not.toBe('none');
      map.jumpTo({ center: [150, 150], scale: map.getCamera().scale * 2 });
      await vi.waitFor(() => expect(map.rendering.stats().vectorTileHits).toBeGreaterThan(0));
      expect(response.mock.calls.filter(([url]) => url.endsWith('pbf'))).toHaveLength(1);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await map.dispose();
    }
  });
});
