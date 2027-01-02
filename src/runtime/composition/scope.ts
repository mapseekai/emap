import '../context/promise-with-resolvers';
import { Context, type Fiber } from 'cordis';
import { contextFibers } from '../context/inspection';
import { EmapError } from '../../shared/emap-error';
import type { Services } from '../contracts';
import type { PluginHandle, ScopeAPI } from './api';
import { listeners } from './events';
import { componentOf, isConfigured, type PluginEntry, type Preset } from './presets';
import { serviceView } from './services';

interface Parent {
  readonly ctx: Context;
  readonly ready: Promise<void>;
  dispose(): Promise<void>;
}

interface ScopeOptions {
  readonly kind: keyof Preset;
  readonly caller?: unknown;
  readonly plugins?: readonly PluginEntry[];
  readonly parents?: readonly Parent[];
  readonly owned?: readonly Parent[];
}

interface Lifetime {
  readonly kind: keyof Preset;
  readonly leases: Set<symbol>;
  readonly borrowed: Map<Fiber, number>;
  readonly configs: WeakMap<Fiber, unknown>;
  readonly ready: WeakSet<Fiber>;
  closed: boolean;
}

const lifetimes = new WeakMap<Context, Lifetime>();
const unloadChecks = new WeakMap<Fiber, () => void>();

/** Dynamic unload must leave a leased provider active when a resource owner still uses it. */
export function beforeUnload(ctx: Context, check: () => void) {
  unloadChecks.set(ctx.fiber, check);
}

let serial = 0;

function unavailable(kind: string) {
  return new EmapError('SERVICE_DISPOSED', `${kind} scope disposed`, { kind });
}

function stateOf(scope: Pick<Parent, 'ctx'>) {
  const state = lifetimes.get(scope.ctx[Context.root]);
  if (!state || state.closed) throw unavailable(state?.kind ?? 'external');
  return state;
}

export function leaseScope(scope: Pick<Parent, 'ctx'>, label: string): () => void {
  const state = stateOf(scope);
  const lease = Symbol(label);
  state.leases.add(lease);
  return () => {
    state.leases.delete(lease);
  };
}

export function leaseInstalled(
  scope: Pick<Parent, 'ctx'>,
  entries: readonly PluginEntry[],
  dependencies: readonly string[] = [],
): () => void {
  const state = stateOf(scope);
  const { ctx } = scope;
  const selected = new Set<Fiber>();
  const keys = new Set(dependencies);
  function missing(name: string): never {
    throw new EmapError('DEPENDENCY_MISSING', 'Missing installed dependency ' + name, {
      kind: state.kind,
      missing: [name],
    });
  }
  for (const entry of entries) {
    const component = componentOf(entry);
    if (!isConfigured(entry) && component.provides?.length) {
      for (const key of component.provides) keys.add(key);
      continue;
    }
    const installed = [...(ctx.registry.get(component)?.fibers ?? [])].find(
      (fiber) =>
        fiber.isReady &&
        state.ready.has(fiber) &&
        (!isConfigured(entry) ||
          (state.configs.has(fiber) && Object.is(state.configs.get(fiber), entry[1]))),
    );
    if (!installed) missing(component.name ?? 'anonymous');
    selected.add(installed);
  }
  for (const key of keys) {
    const impl = ctx.reflect.store[ctx[Context.isolate][key]];
    if (!impl?.ctx.fiber.isReady || ctx.get(key) === undefined) missing(key);
    let owner = impl.ctx.fiber;
    const root = ctx.fiber;
    while (owner !== root && owner.parent.fiber !== root) owner = owner.parent.fiber;
    if (!state.ready.has(owner)) missing(key);
    selected.add(impl.ctx.fiber);
  }
  for (const fiber of selected) state.borrowed.set(fiber, (state.borrowed.get(fiber) ?? 0) + 1);
  return () => {
    for (const fiber of selected) {
      const count = state.borrowed.get(fiber);
      if (count === 1) state.borrowed.delete(fiber);
      else if (count) state.borrowed.set(fiber, count - 1);
    }
    selected.clear();
  };
}

export function bindServices<S>(
  scope: { readonly ctx: Context; readonly services: Services<S> },
  access: {
    readonly active: () => boolean;
    readonly caller: unknown;
    readonly allow?: (key: keyof S & string) => boolean;
  },
): Services<S> {
  const state = stateOf(scope);
  return serviceView(
    scope.ctx,
    state.kind,
    {
      ...access,
      active: () => !state.closed && access.active(),
      ready: state.ready,
    },
    true,
  );
}

function belongsTo(fiber: Fiber, roots: ReadonlySet<Fiber>): boolean {
  let ancestor = fiber;
  while (!roots.has(ancestor)) {
    const parent = ancestor.parent.fiber;
    if (ancestor === parent) return false;
    ancestor = parent;
  }
  return true;
}

/** Cordis may start injected children after their owner settles. Only a pending
 * injection can wait on another installation; independent handles stay isolated. */
async function settleInstallation(
  ctx: Context,
  kind: string,
  roots: Set<Fiber>,
  registered?: Promise<void>,
) {
  const local = () => contextFibers(ctx).filter((fiber) => belongsTo(fiber, roots));
  for (;;) {
    const current = new Set([...roots, ...local()]);
    await Promise.all(current);
    const next = local();
    if (next.some((fiber) => !current.has(fiber) || !!fiber.inertia)) continue;
    const pending = next.find((fiber) => !fiber.isReady);
    if (!pending) return;
    if (registered) {
      await registered;
      registered = undefined;
      continue;
    }
    const transitions = contextFibers(ctx).flatMap((fiber) =>
      fiber.inertia ? [fiber.inertia] : [],
    );
    if (!transitions.length) {
      await pending;
      checkDependencies(kind, pending);
      continue;
    }
    await Promise.race(transitions);
  }
}

function checkDependencies(kind: string, fiber: Fiber) {
  if (fiber.isReady) return;
  const missing = Object.keys(fiber.inject).filter((key) => !fiber.ctx.get(key));
  throw new EmapError(
    'DEPENDENCY_MISSING',
    `${kind} plugin ${fiber.name} has missing or cyclic dependencies: ${missing.join(', ')}`,
    { kind, plugin: fiber.name, missing },
  );
}

function installConfig(value: unknown, seen = new Map<object, object>()): unknown {
  if (!value || typeof value !== 'object') return value;
  const existing = seen.get(value);
  if (existing) return existing;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    const copy: object = structuredClone(value);
    seen.set(value, copy);
    return copy;
  }
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) copy.push(installConfig(item, seen));
    return copy;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const [key, item] of Object.entries(value)) {
    Object.defineProperty(copy, key, {
      value: installConfig(item, seen),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

async function rollbackInstallation(cause: unknown, dispose: () => Promise<void>): Promise<never> {
  try {
    await dispose();
  } catch (rollback) {
    throw new AggregateError([cause, rollback], 'Plugin activation and rollback failed', { cause });
  }
  throw cause;
}

async function disposeAll(items: readonly (() => Promise<void>)[]) {
  const failures: unknown[] = [];
  for (const dispose of items) {
    try {
      await dispose();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Scope teardown failed');
}

export function createScope<S, E>(options: ScopeOptions): ScopeAPI<S, E> {
  const { kind, plugins = [], parents = [], owned = [], caller } = options;
  const ctx = new Context();
  const state: Lifetime = {
    kind,
    leases: new Set(),
    closed: false,
    borrowed: new Map(),
    configs: new WeakMap(),
    ready: new WeakSet(),
  };
  state.ready.add(ctx.fiber);
  lifetimes.set(ctx, state);
  const release: Array<() => void> = [];
  const failures: unknown[] = [];
  const teardownOwners = new Map<Fiber, unknown[]>();
  // Cordis routes effect teardown failures through its logger instead of rejecting fiber.dispose().
  const stopReporting = ctx.logger.exporter({
    export(message) {
      const fiber = message.fiber?.deref();
      if (message.type === 'error' && fiber?.uid === null) {
        const reason: unknown = message.args[0];
        const owner = [...teardownOwners.keys()].find((root) => belongsTo(fiber, new Set([root])));
        const target = owner && teardownOwners.get(owner);
        (target ?? failures).push(reason);
      }
    },
  });
  ctx.fiber.leak(stopReporting);
  let closing: Promise<void> | undefined;
  let interrupt: (reason: Error) => void;
  const cancelled = new Promise<never>((_, reject) => {
    interrupt = reject;
  });

  function shutdown(): Promise<void> {
    if (closing) return closing;
    state.closed = true;
    interrupt(unavailable(kind));
    closing = disposeAll([
      async () => {
        try {
          await ctx.fiber.dispose();
        } finally {
          stopReporting();
        }
        if (failures.length) throw new AggregateError(failures, 'Plugin teardown failed');
      },
      async () => {
        for (const unlock of release.reverse()) unlock();
      },
      ...[...owned].reverse().map((parent) => () => parent.dispose()),
    ]);
    return closing;
  }

  function dispose(): Promise<void> {
    if (closing) return closing;
    if (state.leases.size) {
      const leases = [...state.leases].map((lease) => lease.description);
      return Promise.reject(
        new EmapError('RESOURCE_IN_USE', `${kind} is in use`, { kind, leases }),
      );
    }
    return shutdown();
  }

  function install(entry: PluginEntry, dispose?: () => void) {
    const component = componentOf(entry);
    const fiber = ctx.registry.use(
      component,
      isConfigured(entry) ? installConfig(entry[1]) : undefined,
      { dispose },
    );
    if (isConfigured(entry)) state.configs.set(fiber, entry[1]);
    return fiber;
  }

  let completeRegistration!: () => void;
  const registered = new Promise<void>((resolve) => {
    completeRegistration = resolve;
  });

  async function start() {
    for (const parent of parents) release.push(leaseScope(parent, kind));
    if (parents.length) await Promise.all(parents.map((parent) => parent.ready));
    if (state.closed) throw unavailable(kind);
    const initial = plugins.map((entry) => install(entry));
    completeRegistration();
    await settleInstallation(ctx, kind, new Set(initial));
    for (const fiber of initial) state.ready.add(fiber);
  }

  const ready = Promise.race([start(), cancelled]).catch(async (error: unknown) => {
    completeRegistration();
    if (state.closed) throw error;
    return rollbackInstallation(error, shutdown);
  });

  function use(entry: PluginEntry): PluginHandle {
    if (state.closed) throw unavailable(kind);
    const id = `${kind}:${++serial}`;
    let stop: (reason: Error) => void;
    const stopped = new Promise<never>((_, reject) => {
      stop = reject;
    });
    const fiber = install(entry, () => {
      stop(unavailable(id));
    });
    const ownership = new Set([fiber]);
    let unloading: Promise<void> | undefined;

    function unload() {
      if (unloading) return unloading;
      if (!state.closed) {
        if ([...state.borrowed.keys()].some((owner) => belongsTo(owner, ownership)))
          return Promise.reject(new EmapError('RESOURCE_IN_USE', id + ' is leased', { id }));
        try {
          for (const provider of contextFibers(ctx)) {
            if (belongsTo(provider, ownership)) unloadChecks.get(provider)?.();
          }
        } catch (error) {
          return Promise.reject(error);
        }
        const busy = Reflect.ownKeys(ctx.reflect.store).filter((key) => {
          const impl = ctx.reflect.store[key as symbol];
          return (
            belongsTo(impl.ctx.fiber, ownership) &&
            [...impl.dependents].some((user) => !belongsTo(user, ownership))
          );
        });
        if (busy.length) {
          return Promise.reject(
            new EmapError('RESOURCE_IN_USE', `${id} has dependents`, { id, busy }),
          );
        }
      }
      return teardown();
    }

    function teardown() {
      state.ready.delete(fiber);
      const errors: unknown[] = [];
      teardownOwners.set(fiber, errors);
      unloading = fiber
        .dispose()
        .then(() => {
          if (errors.length) throw new AggregateError(errors, 'Plugin teardown failed');
        })
        .finally(() => teardownOwners.delete(fiber));
      return unloading;
    }

    const activated = settleInstallation(ctx, kind, ownership, registered).then(() => {
      state.ready.add(fiber);
    });
    const installed = Promise.race([activated, stopped]).catch(async (error: unknown) => {
      if (state.closed || unloading) throw error;
      return rollbackInstallation(error, teardown);
    });
    return Object.freeze({ id, ready: installed, dispose: unload });
  }

  return {
    ctx,
    ready,
    use,
    dispose,
    services: serviceView<S>(
      ctx,
      kind,
      { active: () => !state.closed, caller, ready: state.ready },
      false,
    ),
    ...listeners<E>(ctx),
  };
}
