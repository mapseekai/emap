// @vitest-environment jsdom
import { connectionPlugin } from '@mapseekai/emap/presets/headless';
import { createViewer, createWorkspace, CRSDefinitions } from '@mapseekai/emap';
import { decodeWkb } from '@mapseekai/emap/arrow';
import { mapLibreBasemapPlugin } from '@mapseekai/emap/maplibre';
import { expect, it, vi } from 'vitest';

it('keeps the PostGIS result readable while a failed MapLibre installation is replaced', async () => {
  const page = {
    srid: 4326,
    geometryColumn: 'geom',
    format: 'ewkb',
    encoding: 'hex',
    rowCount: 1,
    offset: 0,
    limit: 1,
    hasMore: true,
    rows: [
      {
        id: 'P',
        geometry: '0101000020e6100000000000000000f03f0000000000000040',
        properties: { name: 'station' },
      },
    ],
  };
  const workspace = await createWorkspace({ plugins: [connectionPlugin] });
  const close = vi.fn(async () => {});
  const container = document.createElement('div');
  Object.defineProperties(container, {
    clientWidth: { value: 400 },
    clientHeight: { value: 300 },
  });
  document.body.append(container);
  const api: { getContext(kind: string): unknown } = HTMLCanvasElement.prototype;
  vi.spyOn(api, 'getContext').mockReturnValue({ clearRect: vi.fn(), setTransform: vi.fn() });
  try {
    workspace.connections.register(
      { id: 'survey', type: 'database', driver: 'postgis', connectionId: 'survey', name: 'Survey' },
      async () => ({
        list: async () => [{ id: 'stations', type: 'vector', name: 'Stations' }],
        async read(id) {
          expect(id).toBe('stations');
          if (page.srid !== 4326) throw new Error('Expected WGS84 coordinates');
          const features = page.rows.map(({ id, geometry, properties }) => {
            const decoded = decodeWkb(Buffer.from(geometry, 'hex'));
            if (decoded?.type !== 'point' || decoded.points.length !== 1)
              throw new Error('Expected a single station point');
            return {
              type: 'Feature',
              id,
              properties,
              geometry: { type: 'Point', coordinates: decoded.points[0] },
            };
          });
          return { value: { type: 'FeatureCollection', features }, complete: !page.hasMore };
        },
        close,
      }),
    );
    const input = {
      type: 'vector',
      crs: CRSDefinitions.WGS84,
      readOnly: true,
      access: 'database',
      resources: [{ connectionId: 'survey', resourceId: 'stations', mode: 'linked' }],
    } as const;
    await expect(workspace.addSource('stations', input)).rejects.toMatchObject({
      code: 'RESOURCE_UNAVAILABLE',
    });
    expect(workspace.hasSource('stations')).toBe(false);
    expect(close).toHaveBeenCalledOnce();
    page.hasMore = false;
    await workspace.addSource('stations', input);
    const map = await createViewer({ container, workspace, autoResize: false });
    try {
      const source = map.getSource('stations');
      if (!source) throw new Error('Expected a published station source');
      const version = map.sources.getVersion('stations');
      expect(source.capabilities.edit).toBe(false);
      expect(source.getBounds()).toEqual([1, 2, 1, 2]);
      expect(source.getCRS()?.coordinateSystem).toBe('EPSG:4326');
      await expect(workspace.connections.close('survey')).rejects.toMatchObject({
        code: 'RESOURCE_IN_USE',
      });
      const unavailable = map.use(
        mapLibreBasemapPlugin({
          createAdapter: () => {
            throw new Error('offline');
          },
        }),
      );
      await expect(unavailable.ready).rejects.toThrow('offline');
      await unavailable.dispose();
      expect(map.services.has('basemap')).toBe(false);
      const setView = vi.fn();
      const dispose = vi.fn();
      const fallback = map.use(
        mapLibreBasemapPlugin({
          adapter: { setView, resize: vi.fn(), setVisible: vi.fn(), dispose },
        }),
      );
      await fallback.ready;
      map.jumpTo({ center: [1, 2], scale: 4 });
      expect(setView).toHaveBeenLastCalledWith(
        expect.objectContaining({ camera: expect.objectContaining({ center: [1, 2] }) }),
      );
      await fallback.dispose();
      expect(dispose).not.toHaveBeenCalled();
      expect(map.services.has('basemap')).toBe(false);
      expect(map.sources.isCurrent(version)).toBe(true);
      expect(
        map.getProperties({
          sourceId: 'stations',
          dataLayerId: source.getLayers()[0].id,
          featureId: 'P',
        }),
      ).toEqual({ name: 'station' });
    } finally {
      await map.dispose();
    }
    expect(close).toHaveBeenCalledOnce();
    await workspace.removeSource('stations');
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    await workspace.dispose();
    container.remove();
    vi.restoreAllMocks();
  }
});
