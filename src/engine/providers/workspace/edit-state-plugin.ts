import type { Component } from 'cordis';
import { EditStateServiceImpl } from './edit-state';
export const editStatePlugin: Component.Object = {
  name: 'provider.edit-state',
  inject: ['mapEvents', 'signals'],
  apply(ctx) {
    ctx.effect(function* () {
      const value = new EditStateServiceImpl({
        events: ctx.mapEvents,
        signals: ctx.signals,
      });
      yield ctx.provide('editState', value);
    });
  },
};
