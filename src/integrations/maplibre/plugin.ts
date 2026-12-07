import type { Plugin } from 'cordis';
import { createMapLibreServiceManager } from './maplibre-service-manager';
export const mapLibrePlugin: Plugin.Object = {
  name: 'provider.maplibre',
  inject: ['surface', 'view', 'projection', 'options', 'mapEvents', 'render'],
  provide: ['mapLibre'],
  apply(ctx) {
    ctx.effect(function* () {
      const surface = ctx.surface;
      const view = ctx.view;
      const projection = ctx.projection;
      const events = ctx.mapEvents;
      const options = ctx.options.mapLibre;
      const render = ctx.render;
      const transform = options?.mapOptions?.transformRequest;
      const transformGlyph = transform
        ? (url: string) => transform(url, 'Glyphs' as import('maplibre-gl').ResourceType)
        : undefined;
      const manager = createMapLibreServiceManager(
        {
          getCanvasContainer: () => surface.getCanvasContainer(),
          getCRS: () => view.getCRS(),
          reproject: (crs) => projection.reproject(crs),
          getCenter: () => view.getCenter(),
          getZoom: () => view.getZoom(),
          setGlyphs: (url) =>
            render.setStyleGlyphs?.(url ? { url, transformRequest: transformGlyph } : undefined),
          on: (type, listener) => events.on(type, listener),
          off: (type, listener) => events.off(type, listener),
        },
        options,
      );
      yield ctx.effect(() => () => manager.destroy());
      yield ctx.provide('mapLibre', manager);
      if (options) void manager.initialize();
    });
  },
};
