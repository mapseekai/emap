import { createOperationsPlugin } from '@mapseekai/emap/analysis';
import type { Component } from '@mapseekai/emap/runtime';
import { emitLocal, publish } from '@mapseekai/emap/runtime';

export interface Measure {
  start(mode: 'distance' | 'area'): void;
}

declare module '@mapseekai/emap/contracts' {
  interface EmapServices { 'geo.measure': Measure }
  interface EmapEvents { 'geo.measure:finish': { meters: number } }
  interface OperationMap {
    'geo.length': {
      input: { source: string };
      output: { meters: number };
    }
  }
}

export function lengthPlugin(measure:(source:string, signal:AbortSignal)=>number) {
  return createOperationsPlugin({
    id: 'geo.length', version: 1, title: 'Total network length',
    schema: {type:'object',required:['source'],properties:{source:{type:'string'}}},
    validate(value){
      if (!value || typeof value!=='object' || !('source' in value) ||
          typeof value.source!=='string' || !value.source) throw new Error('Expected a source ID');
      return {source:value.source};
    },
    plan({source}){
      return {sourceIds:[source],reads:['network:'+source]};
    },
    run({source},signal){
      return {meters:measure(source,signal)};
    },
  });
}

export const measurePlugin: Component = (ctx) => {
  publish(ctx, 'geo.measure', {
    start(mode) {
      if (mode === 'distance') emitLocal(ctx, 'geo.measure:finish', { meters: 0 });
    },
  });
};
