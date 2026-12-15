import { ClickSelectHandler } from '../../../engine/core/handlers/click-select';
import type { Component } from 'cordis';
import { builtinInteractionOptions } from './defaults';
import { createSelectionHandlerHost, selectionHandlerServices } from './host';
export const clickSelectPlugin: Component.Object = {
  name: 'feature.interaction.click-select',
  inject: ['interaction', ...selectionHandlerServices],
  apply(ctx) {
    ctx.effect(function* () {
      const handler = new ClickSelectHandler(createSelectionHandlerHost(ctx));
      yield ctx.effect(() =>
        ctx.interaction.register(handler, { ...builtinInteractionOptions(handler.name) }),
      );
      yield ctx.provide('clickSelect', handler);
    });
  },
};
