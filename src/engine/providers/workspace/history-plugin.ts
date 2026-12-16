import { pluginSignal } from '../../../runtime/context/cancellation';
import type { Component } from 'cordis';
import { HistoryServiceImpl } from './history';
export const historyPlugin: Component.Object = {
  name: 'provider.history',
  inject: ['cache', 'document', 'mapEvents', 'host', 'signals'],
  apply(ctx) {
    const signal = pluginSignal(ctx);
    ctx.effect(function* () {
      const value = new HistoryServiceImpl({
        cache: ctx.cache,
        document: ctx.document,
        events: ctx.mapEvents,
        host: ctx.host,
        signal: signal,
        signals: ctx.signals,
      });
      yield ctx.provide('history', value);
    });
  },
};
