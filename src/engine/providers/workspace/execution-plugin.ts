import type { Component } from 'cordis';
import { ExecutionServiceImpl } from './execution';
export const executionPlugin: Component.Object = {
  name: 'provider.execution',
  inject: ['options'],
  apply(ctx) {
    ctx.effect(function* () {
      const value = new ExecutionServiceImpl();
      yield ctx.effect(() => () => value.dispose());
      yield ctx.provide('execution', value);
      value.configure(ctx.options);
    });
  },
};
