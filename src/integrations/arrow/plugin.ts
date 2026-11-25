import type { Plugin } from 'cordis';
import { registerArrowFormats } from './formats';
export const arrowFormatsPlugin: Plugin.Object = {
  name: 'feature.format.arrow',
  inject: ['formats'],
  apply(ctx) {
    ctx.effect(function* () {
      yield ctx.effect(() => registerArrowFormats(ctx.formats));
    });
  },
};
