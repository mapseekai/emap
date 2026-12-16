import type { Component } from 'cordis';
import { HistoryShortcutService } from './shortcuts';
export const shortcutsPlugin: Component.Object = {
  name: 'provider.shortcuts',
  inject: ['history', 'surface'],
  apply(ctx) {
    ctx.effect(function* () {
      const value = new HistoryShortcutService({
        history: ctx.history,
        surface: ctx.surface,
      });
      yield ctx.effect(() => () => value.dispose());
      yield ctx.provide('shortcuts', value);
    });
  },
};
