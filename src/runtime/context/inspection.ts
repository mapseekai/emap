import { nativeFiberStates } from './state';
import { Context, type Fiber } from 'cordis';

export function contextFibers(ctx: Context): readonly Fiber[] {
  return [...ctx.registry.values()].flatMap((runtime) => [...runtime.fibers]);
}

/** Resolve the provider in this context's isolation realm, not a same-name sibling. */
export function serviceOwner(ctx: Context, name: string): Fiber | undefined {
  return ctx.reflect.store[ctx[Context.isolate][name]]?.ctx.fiber;
}

export function inspectContext(ctx: Context) {
  const implementations = Reflect.ownKeys(ctx.reflect.store).map(
    (key) => ctx.reflect.store[key as symbol],
  );
  return contextFibers(ctx).map((fiber) => ({
    uid: fiber.uid,
    name: fiber.runtime?.name ?? fiber.name,
    state: nativeFiberStates[fiber.state],
    inject: Object.keys(fiber.inject),
    provides: implementations.filter((impl) => impl.ctx.fiber === fiber).map((impl) => impl.name),
    effects: fiber.getEffects(),
  }));
}

export function inspectServices(ctx: Context) {
  return Reflect.ownKeys(ctx.reflect.store)
    .filter((key) => {
      const impl = ctx.reflect.store[key as symbol];
      return ctx[Context.isolate][impl.name] === key;
    })
    .map((key) => {
      const impl = ctx.reflect.store[key as symbol];
      return {
        name: impl.name,
        owner: impl.ctx.fiber.name,
        state: nativeFiberStates[impl.ctx.fiber.state],
      };
    });
}
