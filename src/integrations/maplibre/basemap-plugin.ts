import type { Component, Context } from 'cordis';
import type { BasemapVisibility } from '../../domain/style/basemap';
import { attachBasemap, type MapLibreBasemapOptions, type BasemapClient } from './basemap';

export function mapLibreBasemapPlugin(
  options: MapLibreBasemapOptions = {},
  expose?: (ctx: Context, service: BasemapVisibility) => void,
): Component.Object {
  return {
    name: 'emap.basemap.maplibre',
    inject: ['clientMap'],
    async apply(ctx: Context & { clientMap: BasemapClient }) {
      const controller = new AbortController();
      ctx.effect(() => () => controller.abort());
      await attachBasemap(ctx.clientMap, options, controller.signal, (service) =>
        expose?.(ctx, service),
      );
    },
  };
}
