import { Context } from 'cordis';
import type { EmapEvents, RuntimeEvents, WorkspaceEvents } from '../contracts';

type LocalEvents = RuntimeEvents & WorkspaceEvents & EmapEvents;

const namesByScope = new WeakMap<Context, Map<string, symbol>>();

function registerEventName(ctx: Context, key: string) {
  const root = ctx[Context.root];
  let eventNames = namesByScope.get(root);
  if (!eventNames) {
    eventNames = new Map();
    namesByScope.set(root, eventNames);
  }
  let name = eventNames.get(key);
  if (!name) {
    name = Symbol(key);
    eventNames.set(key, name);
  }
  return name;
}

/** A private name exists once this scope has registered the event. */
export function localEventName(ctx: Context, key: keyof LocalEvents & string) {
  return namesByScope.get(ctx[Context.root])?.get(key);
}

/** Delivers one local event to this scope's subscribers. */
export function emitLocal<K extends keyof LocalEvents & string>(
  ctx: Context,
  key: K,
  payload: LocalEvents[K],
): void {
  const name = localEventName(ctx, key);
  if (name) ctx.emit(name, payload);
}

export function listeners<E>(ctx: Context) {
  type Key = keyof E & string;
  type Listener<K extends Key> = (payload: E[K]) => void;
  const subscriptions = new Map<Key, Map<Listener<never>, () => void>>();

  function off<K extends Key>(name: K, listener: Listener<K>) {
    subscriptions.get(name)?.get(listener)?.();
  }

  function subscribe<K extends Key>(name: K, listener: Listener<K>, once: boolean) {
    const group = subscriptions.get(name) ?? new Map<Listener<never>, () => void>();
    group.get(listener)?.();
    const cancel = ctx.on(registerEventName(ctx, name), (value: E[K]) => {
      if (once) unsubscribe();
      listener(value);
    });
    const unsubscribe = () => {
      if (group.get(listener) !== unsubscribe) return;
      group.delete(listener);
      if (!group.size) subscriptions.delete(name);
      cancel();
    };
    subscriptions.set(name, group);
    group.set(listener, unsubscribe);
    return unsubscribe;
  }

  ctx.effect(() => () => subscriptions.clear());
  return {
    on: <K extends Key>(name: K, listener: Listener<K>) => subscribe(name, listener, false),
    once: <K extends Key>(name: K, listener: Listener<K>) => subscribe(name, listener, true),
    off,
  };
}
