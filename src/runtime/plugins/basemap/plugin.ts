import { publish } from '../../composition/services';
import { mapLibreBasemapPlugin as createProvider } from '../../../integrations/maplibre/basemap-plugin';
import type { MapLibreBasemapOptions } from '../../../integrations/maplibre/basemap';

/** Publishes only visibility to the installing client. The MapLibre peer loads lazily at attachment. */
export function mapLibreBasemapPlugin(options: MapLibreBasemapOptions = {}) {
  return createProvider(options, (ctx, visibility) => {
    publish(ctx, 'basemap', visibility);
  });
}
export { createMapLibreServiceManager } from '../../../integrations/maplibre/maplibre-service-manager';
export type {
  MapLibreModuleLoader,
  MapLibreServiceHost,
  StandaloneMapLibreServiceManager,
} from '../../../integrations/maplibre/maplibre-service-manager';
export type {
  MapLibreOverlayResourceService,
  MapLibreOverlayStyleService,
  MapLibreServiceEventMap,
  MapLibreServiceState,
  MapLibreServiceChangeReason,
  MapLibreServiceChangeEvent,
  MapLibreServiceErrorEvent,
  MapLibreIntegrationOptions,
  MapLibreServiceManager,
  MapLibreBasemapService,
  MapLibreOverlayService,
  MapLibreService as MapLibreServiceDefinition,
} from '../../../integrations/maplibre/maplibre-service';
export type { MapLibreStyleFetch } from '../../../integrations/maplibre/maplibre-overlay-style';
export type { BasemapClient, MapLibreBasemapOptions } from '../../../integrations/maplibre/basemap';
export type { BasemapAdapter, BasemapView } from '../../../domain/style/basemap';
