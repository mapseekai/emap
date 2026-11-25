import type { Context } from 'cordis';

export function pluginSignal(ctx: Context): AbortSignal {
  const controller = new AbortController();
  ctx.effect(
    () => () => controller.abort(new DOMException('Plugin unloaded', 'AbortError')),
    'AbortController',
  );
  return controller.signal;
}
