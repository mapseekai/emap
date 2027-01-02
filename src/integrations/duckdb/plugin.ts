import { createAbortScope } from '../../shared/abort-scope';
import { defineComponent } from 'cordis';

import type { VectorDataset } from '../../domain/data/dataset';
import { DuckDbRuntimeScope, type DuckDbRuntimeOptions } from './runtime-scope';
import { createDuckDbBackend } from './compute';
import { duckDbToolbox, type DuckDbToolExecutionContext } from './registry';
export interface DuckDbProcessing {
  execute(id: string, context: Omit<DuckDbToolExecutionContext, 'runtime'>): Promise<VectorDataset>;
}
/** Supplies one lazy DuckDB runtime. No global setter or eager WASM initialization. */
export function duckDbPlugin(options: DuckDbRuntimeOptions = {}) {
  return defineComponent({
    name: 'provider.duckdb',
    provides: ['duckDb', 'duckDbProcessing'],
    apply(ctx) {
      const controller = new AbortController();
      const { signal } = controller;
      ctx.effect(() => () => controller.abort());
      ctx.effect(function* () {
        const runtime = new DuckDbRuntimeScope(options);
        yield ctx.effect(() => () => runtime.dispose());
        yield ctx.provide('duckDb', runtime);
        const compute = ctx.get('compute');
        if (compute) {
          const memory = ctx.get('workspaceData')?.catalog.memory;
          yield ctx.effect(() =>
            compute.register(createDuckDbBackend(() => runtime.get(), memory)),
          );
        }
        const processing: DuckDbProcessing = {
          async execute(id, input) {
            const operation = createAbortScope([signal, input.signal]);
            try {
              operation.signal.throwIfAborted();
              duckDbToolbox.validate(id, input);
              const active = await runtime.get();
              operation.signal.throwIfAborted();
              const result = await duckDbToolbox.execute(id, {
                ...input,
                runtime: active,
                signal: operation.signal,
              });
              operation.signal.throwIfAborted();
              return result;
            } finally {
              operation.dispose();
            }
          },
        };
        yield ctx.provide('duckDbProcessing', processing);
      });
    },
  });
}

declare module 'cordis' {
  interface Context {
    duckDb: Pick<DuckDbRuntimeScope, 'get' | 'peek'>;
    duckDbProcessing: DuckDbProcessing;
  }
}
