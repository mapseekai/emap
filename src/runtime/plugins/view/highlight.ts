import { defineComponent } from 'cordis';
import { createHighlight } from '../../../engine/view/selection';
import { emitLocal } from '../../composition/events';
import { publish } from '../../composition/services';
import { mapSurface } from './client';

export const highlightPlugin = defineComponent({
  name: 'map.highlight',
  provides: ['highlight'],
  inject: ['clientMap'],
  apply(ctx) {
    const highlight = createHighlight(mapSurface(ctx), (refs) => emitLocal(ctx, 'highlight', refs));
    ctx.effect(() => () => highlight.dispose());
    publish(ctx, 'highlight', highlight.service);
  },
});
