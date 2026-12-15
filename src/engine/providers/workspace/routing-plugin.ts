import type { Component } from 'cordis';
import { EventRoutingService } from './routing';
export const routingPlugin: Component.Object = {
  name: 'provider.routing',
  inject: ['document', 'mapEvents', 'interaction', 'query', 'view'],
  apply(ctx) {
    ctx.effect(function* () {
      const value = new EventRoutingService({
        document: ctx.document,
        events: ctx.mapEvents,
        interaction: ctx.interaction,
        query: ctx.query,
        view: ctx.view,
      });
      yield ctx.effect(() => () => value.dispose());
      yield ctx.provide('routing', value);
    });
  },
};
