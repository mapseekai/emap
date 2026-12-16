import { pluginSignal } from '../../../runtime/context/cancellation';
import { scopedOperationHost } from '../../map/operation-scope';
import type { Component } from 'cordis';
import { AttributeOps } from '../../map/attribute-ops';
import { EditSessions } from '../../map/edit-sessions';
export const editSessionsPlugin: Component.Object = {
  name: 'feature.edit-sessions',
  inject: ['host'],
  apply(ctx) {
    const signal = pluginSignal(ctx);
    ctx.effect(function* () {
      const sessions = new EditSessions(scopedOperationHost(ctx.host, signal));
      yield ctx.effect(() => () => sessions.dispose());
      yield ctx.provide('editSession', sessions);
    });
  },
};
export const attributesPlugin: Component.Object = {
  name: 'feature.attributes',
  inject: ['host'],
  apply(ctx) {
    const signal = pluginSignal(ctx);
    ctx.effect(function* () {
      yield ctx.provide('attributes', new AttributeOps(scopedOperationHost(ctx.host, signal)));
    });
  },
};
