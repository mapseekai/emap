import { createEmapWorkerRuntime } from '../../../integrations/tasklane/runtime';
import { EventDispatcher } from '../../core/events';
import type { Plugin } from 'cordis';
import type { EmapOptions } from '../../../runtime/services/options';
import { TopologySource } from '../../../domain/source/topology-source';
import { RenderSignals } from './signals';

function toMapError(cause: unknown): Error {
  const fallbackMessage = 'Map operation failed';
  try {
    if (cause instanceof Error) return cause;
    if (cause === null || (typeof cause !== 'object' && typeof cause !== 'function')) {
      return new Error(String(cause), { cause });
    }
    const reason = 'reason' in cause ? cause.reason : undefined;
    const message = 'message' in cause ? cause.message : undefined;
    const text = typeof message === 'string' ? message : reason;
    return Object.assign(new Error(typeof text === 'string' ? text : fallbackMessage, { cause }), {
      ...('kind' in cause && { kind: cause.kind }),
      ...('field' in cause && { field: cause.field }),
      ...(typeof reason === 'string' && { reason }),
    });
  } catch {
    return new Error(fallbackMessage, { cause });
  }
}

class MapEventDispatcher extends EventDispatcher {
  override fire<T = Record<string, unknown>>(type: string, data?: T): this;
  override fire(type: string, data?: Record<string, unknown>): this {
    return type === 'error'
      ? super.fire(type, { ...data, error: toMapError(data?.error) })
      : super.fire(type, data);
  }
}

export function optionsPlugin(options: EmapOptions): Plugin.Object {
  return {
    name: 'host.options',
    provide: ['options'],
    apply(ctx) {
      ctx.effect(function* () {
        const workerRuntime =
          options.workerRuntime ??
          createEmapWorkerRuntime({
            urls: {
              mapshaper: options.workerUrl ?? 'emap-worker.js',
              geometry: options.geometryWorkerUrl,
              msdf: options.msdfWorkerUrl,
            },
            sizes: { mapshaper: options.workerPoolSize ?? 1 },
          });
        if (!options.workerRuntime) yield () => workerRuntime.dispose();
        yield ctx.provide('options', Object.freeze({ ...options, workerRuntime }));
      });
    },
  };
}
export const eventsPlugin: Plugin.Object = {
  name: 'provider.events',
  provide: ['mapEvents'],
  apply(ctx) {
    ctx.effect(function* () {
      yield ctx.provide('mapEvents', new MapEventDispatcher());
    });
  },
};
export const renderSignalsPlugin: Plugin.Object = {
  name: 'provider.render-signals',
  inject: ['mapEvents', 'document'],
  provide: ['signals'],
  apply(ctx) {
    ctx.effect(function* () {
      yield ctx.provide('signals', new RenderSignals(ctx.mapEvents, ctx.document));
    });
  },
};
export const topologySourceFactoryPlugin: Plugin.Object = {
  name: 'provider.topology-source',
  inject: ['formats'],
  provide: ['sourceFactory'],
  apply(ctx) {
    ctx.effect(function* () {
      const formats = ctx.formats;
      yield ctx.provide('sourceFactory', {
        create: (id, options) => TopologySource.create(id, options),
        async fromInput(id, input, options) {
          const source = new TopologySource(id, { ...options, formats });
          await source.setData(input);
          return source;
        },
        fromDataset(id, dataset) {
          const source = new TopologySource(id, { formats });
          source.setDataset(dataset, false);
          return source;
        },
      });
    });
  },
};
