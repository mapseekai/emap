import { BoxSelectHandler } from '../../../engine/core/handlers/box-select';
import type { Component } from 'cordis';
import { builtinInteractionOptions } from './defaults';
import { createSelectionHandlerHost, selectionHandlerServices } from './host';
export const boxSelectPlugin: Component.Object = {
  name: 'feature.interaction.box-select',
  inject: ['interaction', ...selectionHandlerServices],
  apply(ctx) {
    ctx.effect(function* () {
      const handler = new BoxSelectHandler(createSelectionHandlerHost(ctx));
      yield ctx.effect(() =>
        ctx.interaction.register(handler, { ...builtinInteractionOptions(handler.name) }),
      );
      yield ctx.provide('boxSelect', handler);
    });
  },
};
