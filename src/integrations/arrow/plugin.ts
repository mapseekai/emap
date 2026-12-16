import type { Component } from 'cordis';
import { registerArrowFormats } from './formats';
export const arrowFormatsPlugin: Component.Object = {
  name: 'feature.format.arrow',
  inject: ['formats'],
  apply(ctx) {
    ctx.effect(function* () {
      yield ctx.effect(() => registerArrowFormats(ctx.formats));
    });
  },
};
