import type { Component } from 'cordis';
import { type DatasetFormatPlugin } from '../../services/formats';
import { FormatRegistry } from '../../../domain/source/format-registry';
export const formatsPlugin: Component.Object = {
  name: 'provider.formats',
  apply(ctx) {
    ctx.effect(function* () {
      const formats = new FormatRegistry();
      yield ctx.effect(() => () => formats.dispose());
      yield ctx.provide('formats', formats);
    });
  },
};
export function formatPlugin(format: DatasetFormatPlugin): Component.Object {
  return {
    name: `feature.format.${format.name}`,
    inject: ['formats'],
    apply(ctx) {
      ctx.effect(function* () {
        yield ctx.effect(() => ctx.formats.register(format));
      });
    },
  };
}
