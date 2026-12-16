import type { Component } from 'cordis';
import { ControlServiceImpl } from './controls';
export const controlsPlugin: Component.Object = {
  name: 'provider.controls',
  inject: ['controlContext', 'mapEvents', 'surface'],
  apply(ctx) {
    ctx.effect(function* () {
      const value = new ControlServiceImpl({
        ctx,
        controlContext: ctx.controlContext,
        events: ctx.mapEvents,
        surface: ctx.surface,
      });
      yield ctx.effect(() => () => value.dispose());
      yield ctx.provide('controls', value);
    });
  },
};
