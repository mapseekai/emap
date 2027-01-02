import { defineComponent } from 'cordis';
import { rasterDisplay } from '../../../engine/view/raster';
import { publish } from '../../composition/services';
import { mapSurface } from '../view/client';

/** Attaches native image controls to one client. The decoder stays lazy until a file is imported. */
export const rasterDisplayPlugin = defineComponent({
  name: 'map.raster',
  inject: ['clientMap', 'rendering'],
  apply(ctx) {
    const surface = mapSurface(ctx);
    const display = rasterDisplay(surface, ctx.clientMap.sources, async (file, options) => {
      const { prepareDisplayFile } = await import('../../../integrations/geotiff/display-file');
      return prepareDisplayFile(file, options, surface.options.maxInputBytes);
    });
    ctx.effect(() => () => display.dispose());
    publish(ctx, 'raster', display.service);
  },
});
