import * as Cordis from 'cordis';

/** Upstream's runtime enum is declared as ambient const enum. Reflect preserves
 * isolatedModules support without copying or reimplementing its state values. */
export const nativeFiberStates = Reflect.get(
  Cordis as unknown as Record<string, unknown>,
  'FiberState',
) as Readonly<typeof Cordis.FiberState & Record<Cordis.Fiber['state'], string>>;
