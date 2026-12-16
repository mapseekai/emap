import { LassoSelectHandler } from '../../../engine/core/handlers/lasso-select';
import type { Component } from 'cordis';
import { builtinInteractionOptions } from './defaults';
import { createSelectionHandlerHost, selectionHandlerServices } from './host';
export const lassoSelectPlugin: Component.Object = {
  name: 'feature.interaction.lasso-select',
  inject: ['interaction', ...selectionHandlerServices],
  apply(ctx) {
    ctx.effect(function* () {
      const handler = new LassoSelectHandler(createSelectionHandlerHost(ctx));
      yield ctx.effect(() =>
        ctx.interaction.register(handler, { ...builtinInteractionOptions(handler.name) }),
      );
      yield ctx.provide('lassoSelect', handler);
    });
  },
};
