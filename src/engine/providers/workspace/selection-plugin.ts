import type { Component } from 'cordis';
import { SelectionServiceImpl } from './selection';
export const selectionPlugin: Component.Object = {
  name: 'provider.selection',
  inject: ['document', 'mapEvents', 'signals'],
  apply(ctx) {
    ctx.effect(function* () {
      const value = new SelectionServiceImpl({
        document: ctx.document,
        events: ctx.mapEvents,
        signals: ctx.signals,
      });
      yield ctx.provide('selection', value);
    });
  },
};
