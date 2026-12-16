import { ReshapeFeatureHandler } from '../../../engine/core/handlers/reshape-feature';
import type { Component } from 'cordis';
import { builtinInteractionOptions } from './defaults';
import { createEditHandlerHost, editHandlerServices } from './host';
export const reshapeFeaturePlugin: Component.Object = {
  name: 'feature.interaction.reshape-feature',
  inject: ['interaction', ...editHandlerServices],
  apply(ctx) {
    ctx.effect(function* () {
      const handler = new ReshapeFeatureHandler(createEditHandlerHost(ctx));
      yield ctx.effect(() =>
        ctx.interaction.register(handler, {
          ...builtinInteractionOptions(handler.name),
          mode: 'reshape',
          blocks: ['pan'],
        }),
      );
      yield ctx.provide('reshapeFeature', handler);
    });
  },
};
