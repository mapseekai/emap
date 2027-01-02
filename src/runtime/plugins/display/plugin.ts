import { defineComponent } from 'cordis';
import type { LayerSpecification } from '../../../domain/style/specification';
import { installMeasurement, type MeasureOptions } from '../../../engine/view/measure';
import { mapSurface, type ViewClient } from '../view/client';
import { publish } from '../../composition/services';

export { linkMaps, linkMapsPlugin, type LinkOptions } from './link';
export type { MeasureOptions } from '../../../engine/view/measure';

/** Coordinates and display-local overlays are the only dependencies of measurement. */
export function createMeasurePlugin(options: Pick<MeasureOptions, 'snap' | 'save'> = {}) {
  return defineComponent({
    name: 'map.measure',
    inject: ['clientMap', 'interactions', 'rendering'],
    apply(ctx) {
      const map = ctx.clientMap;
      const reader = installMeasurement(mapSurface(ctx), {
        ...options,
        canSave: (source) => map.can('edit', { source }),
      });
      ctx.effect(() => reader.dispose);
      publish(ctx, 'measure', reader.service);
    },
  });
}

/** Viewer measurement has no optional writer installed by default. */
export const measurePlugin = createMeasurePlugin();

export function installAutoStyle(
  map: Pick<ViewClient, 'getSources' | 'getLayers' | 'getLayer' | 'addLayer' | 'on'>,
  importedGeneration: (id: string) => string | undefined,
) {
  const seen = new Map<string, Set<string | undefined>>();
  const update = () => {
    const visible = map.getLayers();
    for (const source of map.getSources()) {
      if (source.status !== 'ready' && source.status !== 'partial') continue;
      const generation = importedGeneration(source.id);
      if (generation === undefined) continue;
      const styled = seen.get(generation) ?? new Set<string | undefined>();
      seen.set(generation, styled);
      const add = (id: string | undefined, type: LayerSpecification['type']) => {
        if (styled.has(id)) return;
        styled.add(id);
        if (
          visible.some(
            (layer) =>
              layer.source === source.id &&
              (layer.type === 'raster' ? id === undefined : layer['source-layer'] === id),
          )
        )
          return;
        let name = 'auto-' + source.id + (id ? '-' + id : '');
        for (let suffix = 1; map.getLayer(name); suffix++)
          name = 'auto-' + source.id + (id ? '-' + id : '') + '-' + suffix;
        const spec = { id: name, source: source.id };
        if (type === 'raster') map.addLayer({ ...spec, type });
        else map.addLayer({ ...spec, type, 'source-layer': id });
      };
      if (source.type === 'raster' || source.type === 'image' || source.type === 'raster-tile')
        add(undefined, 'raster');
      else if (source.type === 'vector') {
        for (const layer of source.getLayers()) {
          if (layer.geometry_type === 'table') continue;
          add(
            layer.id,
            layer.geometry_type === 'polygon'
              ? 'fill'
              : layer.geometry_type === 'polyline'
                ? 'line'
                : 'circle',
          );
        }
      }
    }
  };
  const detach = map.on('sources', update);
  try {
    update();
    return detach;
  } catch (error) {
    detach();
    throw error;
  }
}

/** Workspace peers observe the import without acquiring new display layers. */
export const autoStylePlugin = defineComponent({
  name: 'map.auto-style',
  inject: ['clientMap'],
  apply(ctx) {
    const { catalog, caller } = mapSurface(ctx);
    ctx.effect(() =>
      installAutoStyle(ctx.clientMap, (id) => {
        const record = catalog.state.sources.get(id);
        return record?.importer === caller.initiator ? record.generation : undefined;
      }),
    );
  },
});
