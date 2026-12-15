import type { Component } from 'cordis';
import { SurfaceServiceImpl } from './surface';
export const surfacePlugin: Component.Object = {
  name: 'provider.surface',
  inject: ['options'],
  apply(ctx) {
    ctx.effect(function* () {
      const value = new SurfaceServiceImpl();
      yield ctx.effect(() => () => value.dispose());
      yield ctx.provide('surface', value);
      value.initialize(ctx.options);
    });
  },
};
