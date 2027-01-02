import { Context, type Fiber, type Impl } from 'cordis';
import { EmapError } from '../../shared/emap-error';
import type { EmapServices, RuntimeServices, Services, WorkspaceServices } from '../contracts';

type PublicKey = keyof (RuntimeServices & WorkspaceServices & EmapServices);
type PublicValue<K> = K extends keyof RuntimeServices ? RuntimeServices[K] : never;
type WorkspaceValue<K> = K extends keyof WorkspaceServices ? WorkspaceServices[K] : never;
type EmapValue<K> = K extends keyof EmapServices ? EmapServices[K] : never;

interface Publication {
  readonly owner: Fiber;
  readonly installation: Fiber;
  readonly value: object;
  readonly bind?: (caller: unknown) => object;
}

const publications = new WeakMap<Impl, Publication>();

function register(ctx: Context, key: string, value: object, bind?: Publication['bind']) {
  const revoke = ctx.provide(key, value);
  const impl = ctx.reflect.store[ctx[Context.isolate][key]];
  const owner = impl.ctx.fiber;
  let installation = owner;
  const root = ctx[Context.root].fiber;
  while (installation !== root && installation.parent.fiber !== root)
    installation = installation.parent.fiber;
  publications.set(impl, { value, owner, installation, bind });
  return ctx.effect(() => () => {
    publications.delete(impl);
    return revoke();
  });
}

/** Registers one service with Cordis and exposes it to its own scope only. */
export function publish<K extends PublicKey & string>(
  ctx: Context,
  key: K,
  api: (PublicValue<K> | WorkspaceValue<K> | EmapValue<K>) & object,
): () => Promise<void> {
  return register(ctx, key, api);
}

/** Exposes a local API factory. Its caller is supplied by the owning SDK, never by API arguments. */
export function publishFor<K extends PublicKey & string>(
  ctx: Context,
  key: K,
  bind: (caller: unknown) => (PublicValue<K> | WorkspaceValue<K> | EmapValue<K>) & object,
): () => Promise<void> {
  return register(ctx, key, bind, bind);
}

export interface ServiceAccess<S> {
  readonly active: () => boolean;
  readonly ready: WeakSet<Fiber>;
  readonly caller: unknown;
  readonly allow?: (key: keyof S & string) => boolean;
}

function guarded(
  service: object,
  check: () => void,
  views = new WeakMap<object, object>(),
): object {
  const existing = views.get(service);
  if (existing) return existing;
  const methods = new WeakMap<object, object>();
  // The facade keeps frozen methods wrappable without changing their property descriptors.
  const facade =
    typeof service === 'function'
      ? (...args: unknown[]) => {
          check();
          const result: unknown = Reflect.apply(service, undefined, args);
          return result === service ? proxy : result;
        }
      : Array.isArray(service)
        ? []
        : {};
  const proxy: object = new Proxy(facade, {
    get(_target, key) {
      check();
      const value: unknown = Reflect.get(service, key, service);
      if (typeof value === 'function') {
        const previous = methods.get(value);
        if (previous) return previous;
        const method = (...args: unknown[]) => {
          check();
          const result: unknown = Reflect.apply(value, service, args);
          return result === service ? proxy : result;
        };
        methods.set(value, method);
        return method;
      }
      if (value === null || typeof value !== 'object') return value;
      if (value === service) return proxy;
      if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Blob)
        return value;
      return guarded(value, check, views);
    },
    has(_target, key) {
      check();
      return Reflect.has(service, key);
    },
    ownKeys() {
      check();
      return Reflect.ownKeys(service);
    },
    getOwnPropertyDescriptor(target, key) {
      check();
      const local = Reflect.getOwnPropertyDescriptor(target, key);
      if (local && !local.configurable) return local;
      const descriptor = Reflect.getOwnPropertyDescriptor(service, key);
      if (!descriptor) return;
      return {
        configurable: true,
        enumerable: descriptor.enumerable,
        get: (): unknown => Reflect.get(proxy, key),
      };
    },
    set: () => false,
    deleteProperty: () => false,
    defineProperty: () => false,
    preventExtensions: () => false,
    setPrototypeOf: () => false,
  });
  views.set(service, proxy);
  return proxy;
}

export function serviceView<S>(
  ctx: Context,
  kind: string,
  access: ServiceAccess<S>,
  restricted: boolean,
): Services<S> {
  type Key = keyof S & string;
  const handles = new WeakMap<Publication, object>();
  const store = ctx.reflect.store;
  const isolate = ctx[Context.isolate];

  function lookup(key: Key) {
    const entry = publications.get(store[isolate[key]]);
    if (!entry || !entry.owner.isReady || !access.ready.has(entry.installation) || !access.active())
      return;
    if (restricted && !entry.bind) return;
    if (access.allow && !access.allow(key)) return;
    return entry;
  }

  function get<K extends Key>(key: K): S[K] | undefined {
    const entry = lookup(key);
    if (!entry) return;
    let handle = handles.get(entry);
    if (!handle) {
      const api: object = entry.bind ? entry.bind(access.caller) : entry.value;
      handle = guarded(api, () => {
        if (lookup(key) !== entry) {
          throw new EmapError('SERVICE_DISPOSED', `${kind} service ${key} expired`, { kind, key });
        }
      });
      handles.set(entry, handle);
    }
    return handle as S[K];
  }

  return Object.freeze({
    get,
    has: (key: Key) => !!lookup(key),
    require<K extends Key>(key: K): S[K] {
      const result = get(key);
      if (result === undefined) {
        throw new EmapError('SERVICE_UNAVAILABLE', `${kind} service ${key} unavailable`, {
          kind,
          key,
        });
      }
      return result;
    },
    list() {
      const keys: Key[] = [];
      for (const key in isolate) if (lookup(key as Key)) keys.push(key as Key);
      return Object.freeze(keys);
    },
  });
}
