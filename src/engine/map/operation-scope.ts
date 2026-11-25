import type { EmapHostInternal } from './emap-host';

const scopeSignals = new WeakMap<EmapHostInternal, readonly AbortSignal[]>();

export function operationSignals(host: EmapHostInternal): readonly AbortSignal[] {
  return scopeSignals.get(host) ?? [];
}

export function scopedOperationHost(host: EmapHostInternal, signal: AbortSignal): EmapHostInternal {
  const scoped = new Proxy(host, {
    get(target, key, receiver): unknown {
      if (key === '_removed') return signal.aborted || target._removed;
      return Reflect.get(target, key, receiver);
    },
    set(target, key, value) {
      return Reflect.set(target, key, value);
    },
  });
  scopeSignals.set(scoped, [...operationSignals(host), signal]);
  return scoped;
}
