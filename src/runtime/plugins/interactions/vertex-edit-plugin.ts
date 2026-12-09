import { VertexEditHandler } from '../../../engine/core/handlers/vertex-edit';
import type { Plugin } from 'cordis';
import { presentVertexContextMenu } from '../../../ui/vertex-context-menu';
import { builtinInteractionOptions } from './defaults';
import { createEditHandlerHost, editHandlerServices } from './host';
export const vertexEditPlugin: Plugin.Object = {
  name: 'feature.interaction.vertex-edit',
  inject: ['interaction', ...editHandlerServices],
  provide: ['vertexEdit'],
  apply(ctx) {
    ctx.effect(function* () {
      const host = createEditHandlerHost(ctx);
      let preview: typeof host._previewVertexDrag;
      ctx.inject(['render'], (renderCtx) => {
        preview = (region) => renderCtx.render.previewVertexDrag?.(region) ?? false;
        renderCtx.effect(() => () => {
          preview = undefined;
        });
      });
      const handler = new VertexEditHandler({
        _previewVertexDrag: (region) => preview?.(region) ?? false,
        ...host,
        _presentVertexContextMenu: (request) =>
          presentVertexContextMenu(host.getCanvasContainer(), request),
      });
      yield ctx.effect(() =>
        ctx.interaction.register(handler, {
          ...builtinInteractionOptions(handler.name),
          mode: 'vertex',
          blocks: ['pan'],
        }),
      );
      yield ctx.provide('vertexEdit', handler);
    });
  },
};
