import { DrawFeatureHandler } from '../../../engine/core/handlers/draw-feature';
import type { Component } from 'cordis';
import { builtinInteractionOptions } from './defaults';
import { createEditHandlerHost, editHandlerServices } from './host';
export const drawFeaturePlugin: Component.Object = {
  name: 'feature.interaction.draw-feature',
  inject: ['interaction', ...editHandlerServices],
  apply(ctx) {
    ctx.effect(function* () {
      const handler = new DrawFeatureHandler(createEditHandlerHost(ctx));
      yield ctx.effect(() =>
        ctx.interaction.register(handler, {
          ...builtinInteractionOptions(handler.name),
          mode: 'draw',
          blocks: ['pan'],
        }),
      );
      yield ctx.provide('drawFeature', handler);
    });
  },
};
