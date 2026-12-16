import type { Component } from 'cordis';
import { ScaleServiceImpl } from './scale';
export const scalePlugin: Component.Object = {
  name: 'provider.scale',
  inject: ['view'],
  apply(ctx) {
    ctx.effect(function* () {
      const value = new ScaleServiceImpl({ view: ctx.view });
      yield ctx.provide('scale', value);
    });
  },
};
