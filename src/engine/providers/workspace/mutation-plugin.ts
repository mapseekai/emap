import type { Component } from 'cordis';
import { FeatureMutationService } from './mutation';
export const mutationPlugin: Component.Object = {
  name: 'provider.mutation',
  inject: ['cache', 'document', 'history', 'selection', 'signals'],
  apply(ctx) {
    ctx.effect(function* () {
      const value = new FeatureMutationService({
        cache: ctx.cache,
        document: ctx.document,
        history: ctx.history,
        selection: ctx.selection,
        signals: ctx.signals,
      });
      yield ctx.provide('mutation', value);
    });
  },
};
