import type { Plugin } from 'cordis';
import { documentSeesProvider } from './document-plugin';
import { ViewServiceImpl } from './view';
export const viewPlugin: Plugin.Object = {
  name: 'provider.view',
  inject: ['document', 'mapEvents', 'signals', 'options'],
  provide: ['view'],
  apply(ctx) {
    ctx.effect(function* () {
      const value = new ViewServiceImpl({
        document: ctx.document,
        events: ctx.mapEvents,
        signals: ctx.signals,
        options: ctx.options,
      });
      yield ctx.effect(() => () => value.dispose());
      yield ctx.provide('view', value);
      if (!documentSeesProvider(ctx, 'view', value)) return;

      const events = ctx.mapEvents;
      const onReset = () => value.reset();
      events.on('reset', onReset);
      yield ctx.effect(() => () => {
        events.off('reset', onReset);
      });
    });
  },
};
