import { pluginSignal } from '../../runtime/context/cancellation';
import { scopedOperationHost } from '../../engine/map/operation-scope';
import type { Component } from 'cordis';
import { MapshaperOps } from '../../engine/map/mapshaper-ops';
export const mapshaperProcessingPlugin: Component.Object = {
  name: 'feature.mapshaper-processing',
  inject: ['host'],
  apply(ctx) {
    const signal = pluginSignal(ctx);
    ctx.effect(function* () {
      yield ctx.provide('ops', new MapshaperOps(scopedOperationHost(ctx.host, signal)));
    });
  },
};
