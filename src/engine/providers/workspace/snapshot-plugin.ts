import { pluginSignal } from '../../../runtime/context/cancellation';
import type { Plugin } from 'cordis';
import { SnapshotServiceImpl } from './snapshot';
export const snapshotPlugin: Plugin.Object = {
  name: 'provider.snapshot',
  inject: ['document', 'source'],
  provide: ['snapshot'],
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
