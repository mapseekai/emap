import { nativeFiberStates } from './state';
import { type Context } from 'cordis';
import { contextFibers } from './inspection';

/** Wait only for Cordis's own transitions; this does not resolve or activate dependencies. */
export async function settleContext(ctx: Context): Promise<void> {
  while (true) {
    const fibers = new Set(contextFibers(ctx));
    await Promise.all(fibers);
    if (
      contextFibers(ctx).every(
        (fiber) => fibers.has(fiber) && !fiber.inertia && fiber.state !== nativeFiberStates.FAILED,
      )
    )
      return;
  }
}
