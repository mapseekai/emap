import { defineComponent } from 'cordis';
import { installRegionTools } from '../../../engine/view/region';
import { createSelection } from '../../../engine/view/selection';
import { emitLocal } from '../../composition/events';
import { publish } from '../../composition/services';
import { mapSurface } from './client';

export const selectionPlugin = defineComponent({
  name: 'map.selection',
  inject: ['clientMap', 'interactions'],
  apply(ctx) {
    const selection = createSelection(mapSurface(ctx), (refs) => emitLocal(ctx, 'selection', refs));
    ctx.effect(() => () => selection.dispose());
    const release = installRegionTools(mapSurface(ctx), selection.service);
    ctx.effect(() => release);
    publish(ctx, 'selection', selection.service);
  },
});
