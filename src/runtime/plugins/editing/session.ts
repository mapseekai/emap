import { defineComponent } from 'cordis';
import { createEditingSession } from '../../../engine/editing/session';
import { publish } from '../../composition/services';
import { mapSurface } from '../view/client';

export const editingPlugin = defineComponent({
  name: 'map.editing',
  inject: ['clientMap', 'interactions', 'selection'],
  apply(ctx) {
    const map = ctx.clientMap;
    if (map.readOnly) return;
    const surface = mapSurface(ctx);
    const session = createEditingSession(surface, map.mutation, () => map.selection.getAll());
    ctx.effect(() => () => session.dispose());
    publish(ctx, 'editing', session.service);
    const controller = new AbortController();
    const keys = (event: KeyboardEvent) => {
      if (event.target !== surface.scene.canvas || event.isComposing || event.defaultPrevented)
        return;
      let action: Promise<unknown> | undefined;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'z') {
        if (event.shiftKey ? map.canRedo() : map.canUndo())
          action = event.shiftKey ? map.redoAsync() : map.undoAsync();
      } else if (event.key === 'Delete' && map.selection.getAll().length)
        action = session.service.deleteSelected();
      if (action) {
        event.preventDefault();
        void action.catch((error: unknown) => surface.fire('error', { error }));
      }
    };
    map.getContainer().addEventListener('keydown', keys, { signal: controller.signal });
    ctx.effect(() => () => controller.abort());
  },
});
