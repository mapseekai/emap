import type { Component } from 'cordis';
import { ExpressionPolicyService } from './policy';
export const policyPlugin: Component.Object = {
  name: 'provider.policy',
  inject: ['mapEvents', 'options'],
  apply(ctx) {
    ctx.effect(function* () {
      const value = new ExpressionPolicyService({ events: ctx.mapEvents });
      yield ctx.provide('policy', value);
      value.setExpressionPolicy(ctx.options.expressionPolicy ?? 'disabled');
    });
  },
};
