# Use optional providers with a viewer and a workspace

A survey viewer can open a local elevation raster and a read-only station query before it attaches a basemap. Keep the source IDs and connection lifetime in the workspace. Install the basemap on each map that needs it. A failed basemap can then be replaced while the station query stays open.

For the WKB example below, install the `apache-arrow` peer used by the ESM `/arrow` entry. See [choosing an entry](integration.md#install-and-choose-an-entry) for the table and IPC boundary.

## MapLibre

Import `mapLibreBasemapPlugin` from `@mapseekai/emap/maplibre`. For an optional basemap, install it after `createViewer` resolves. An application can continue with the native layers if installation fails.

```ts
import { mapLibreBasemapPlugin } from '@mapseekai/emap/maplibre';
import type { MapInstance } from '@mapseekai/emap';

export async function attachBasemap(map: MapInstance, style: string) {
  const handle = map.use(mapLibreBasemapPlugin({ style, onError: console.error }));
  try {
    await handle.ready;
    return handle;
  } catch (error) {
    await handle.dispose();
    console.error(error);
    return undefined;
  }
}
```

With the standalone `emap.js` script, copy `maplibre-gl-worker.mjs` and `maplibre-gl-shared.mjs` from the same release into that script's directory. Include `maplibre-gl-LICENSE.txt` with the distribution. For an ESM build, preserve the worker and shared module supplied by the installed MapLibre version beside its generated chunk. In both cases check that a local GeoJSON source draws a feature. A background color alone can render while a worker request fails.

Use `map.services.get('basemap')` to decide whether to show a visibility switch. A borrowed `adapter` must supply `setVisible` for the switch to appear. The host owns that adapter. A `createAdapter` factory transfers ownership to the installation. Unload it with `await handle.dispose()`. For errors after startup, use `onError` and let the user hide or remove the basemap.

## GDAL and external overviews

When GDAL returns an `overviewFile`, keep the original TIFF and its matching `<filename>.ovr` together. The map path uses `rasterDisplayPlugin` from `@mapseekai/emap/display`. Await its installation, then call `map.raster.addFile(id, file, { overviewFile })`. Use `map.raster.remove(id)` to remove an image that this display imported.

If overview generation fails, offer to open the original with `map.raster.addFile(id, file)`. Large images can require an overview. When restoring a saved reference, retain the identity check. If the referenced sidecar is absent or changed, ask the user to reattach it or open the original as a new import.

For a shared workspace, install `rasterPlugin` on the workspace first. Pass the pair to `openGeoTIFF` from `@mapseekai/emap/geotiff`, then register the reader with `workspace.addSource(id, { type: 'raster', data: reader })`. The reader belongs to the host. After all consumers release it, call `reader.dispose()` and await `reader.settled`. Deploy the matching [decoder worker](worker-runtime.md).

## PostGIS

Keep database credentials at the gateway. Create the workspace with `plugins: [connectionPlugin]` from `@mapseekai/emap/presets/headless`. In this example the application supplies an authorized `queryWkb` function that starts at offset zero. It returns hex EWKB for single stations in EPSG:4326 and reports the SRID separately. The session reads a complete result or declines publication.

```ts
import { CRSDefinitions, type Workspace } from '@mapseekai/emap';
import { decodeWkb } from '@mapseekai/emap/arrow';
import type { Cancellation } from '@mapseekai/emap/contracts';

type StationPage = {
  srid: number;
  offset: number;
  hasMore: boolean;
  rows: { id: string; geometry: string; properties: { name: string } }[];
};

export async function openStations(
  workspace: Workspace,
  queryWkb: (signal?: Cancellation) => Promise<StationPage>,
) {
  workspace.connections.register(
    { id: 'survey', type: 'database', driver: 'postgis', connectionId: 'survey', name: 'Survey' },
    async () => ({
      list: async () => [{ id: 'stations', type: 'vector', name: 'Stations' }],
      async read(id, signal) {
        if (id !== 'stations') throw new Error('Unknown resource');
        const page = await queryWkb(signal);
        if (page.srid !== 4326) throw new Error('Expected WGS84 coordinates');
        if (page.offset !== 0 || page.hasMore) return { complete: false, value: null };
        const features = page.rows.map(({ id, geometry, properties }) => {
          if (!/^(?:[\da-f]{2})+$/i.test(geometry)) throw new Error('Invalid hex geometry');
          const bytes = new Uint8Array(geometry.length / 2);
          for (let i = 0; i < geometry.length; i += 2) {
            bytes[i / 2] = Number.parseInt(geometry.slice(i, i + 2), 16);
          }
          const point = decodeWkb(bytes);
          if (point?.type !== 'point' || point.points.length !== 1)
            throw new Error('Expected one station point');
          return {
            type: 'Feature', id, properties,
            geometry: { type: 'Point', coordinates: point.points[0] },
          };
        });
        return { complete: true, value: { type: 'FeatureCollection', features } };
      },
      async close() {},
    }),
  );
  await workspace.addSource('stations', {
    type: 'vector', crs: CRSDefinitions.WGS84, readOnly: true, access: 'database',
    resources: [{ connectionId: 'survey', resourceId: 'stations', mode: 'linked' }],
  });
}
```

This stateless reader has no resources to close. If your gateway holds a cursor, release it in `close`. Register the connection once per workspace. For an incomplete result the workspace rejects publication with `RESOURCE_UNAVAILABLE` and releases the failed read. Have the gateway assemble all pages from one consistent snapshot, then retry `addSource` on the same registered connection. When the gateway is offline, a host can import a previously exported GeoJSON file as a separate read-only source.

Linked sources hold their session while maps come and go. Remove the source after its last consumer detaches. Closing a connection with a live lease fails with `RESOURCE_IN_USE`.

## External package boundary

The local GDAL 0.3.0 and PostGIS 0.5.0 manifests declare eMAP `^0.17.0` and Cordis `4.0.0-rc.10`. This checkout targets eMAP 0.19.0 and Cordis `4.0.0-rc.15`. The table describes the local service and feature plugin entry points. Test dependency resolution against your own lockfile before adopting these builds. The peer ranges do not match this SDK.

| Entry | Offline result | Host path |
| --- | --- | --- |
| `gdalPlugin()` | Installed and unloaded. An injected worker startup failure left zero pending tasks. | Hand over the original file and any validated overview. |
| `gdalGeoTIFFPlugin()` | Activation failed with `DEPENDENCY_MISSING` for `geoTIFF` even with raster display installed. | Use `map.raster.addFile`. |
| `postgisPlugin(options)` | Installed and unloaded. The client read EWKB through an injected fetch function and rejected calls after disposal. | Use a host connection session and `decodeWkb`. |
| `postgisLayerPlugin()` | Activation failed with `DEPENDENCY_MISSING` for `sourceFactory`, `source`, `layers` and `view`. | Use `workspace.addSource` and `map.addLayer`. |

Both service providers register directly with Cordis. A plugin author can use [public service publication](integration.md) to expose a typed API to UI code. The feature plugins need changes in their own packages before they can mount on this viewer.

Run `pnpm exec vitest run test/integration/adapters test/integration/maplibre/emap-integration.test.ts test/integration/raster/geotiff-reference.test.ts` for the offline host checks. The tests use an injected MapLibre adapter, a PostGIS page fixture and a TIFF pair decoded with the GeoTIFF worker code in process. These checks cover data and lifecycle behavior. A separate browser check used the service entry points above with local data.

- GDAL processed a single-band 256 × 256 GeoTIFF in its Wasm worker. eMAP reopened the generated 128, 64 and 32 pixel overviews and read the same top-left sample as the base image. Reopening without the referenced overview failed with `OVERVIEW_FILE_CHANGED`.
- A fixed local query returned two EPSG:4326 stations from PostgreSQL 17.10 with PostGIS 3.7.0. The host decoded EWKB, retained both names and IDs, and picked both stations on a read-only layer. A disposed client rejected another request.
- MapLibre GL JS 6.8.0 mounted a local background style. The browser read the expected color, toggled visibility and removed the canvas on disposal.

These checks exclude remote tile services, production database gateways, authentication and peer-package upgrades.
