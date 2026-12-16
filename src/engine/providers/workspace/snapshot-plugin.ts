import { pluginSignal } from '../../../runtime/context/cancellation';
import type { Component } from 'cordis';
import { SnapshotServiceImpl } from './snapshot';
export const snapshotPlugin: Component.Object = {
  name: 'provider.snapshot',
  inject: ['document', 'source'],
  apply(ctx) {
    const signal = pluginSignal(ctx);
    ctx.effect(function* () {
      const value = new SnapshotServiceImpl({
        document: ctx.document,
        signal,
        source: ctx.source,
      });
      yield ctx.provide('snapshot', value);
    });
  },
};
