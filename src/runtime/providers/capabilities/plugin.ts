import type { Component } from 'cordis';
import { CapabilityRegistry } from '../../ai/registry';
export const capabilitiesPlugin: Component.Object = {
  name: 'provider.capabilities',
  inject: ['options'],
  apply(ctx) {
    ctx.effect(function* () {
      const registry = new CapabilityRegistry(ctx.options.authorizeCapability);
      yield ctx.effect(() => () => registry.dispose());
      yield ctx.provide('capabilities', registry);
    });
  },
};
