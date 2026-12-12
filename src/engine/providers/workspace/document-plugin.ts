import type { Context, Plugin } from 'cordis';
import type { EventDispatcher } from '../../core/events';
import { WorkspaceDocument } from './document';

export function documentSeesProvider(
  ctx: Context,
  name: 'source' | 'view',
  provider: object,
): boolean {
  const document = ctx.document;
  const ownsProvider = document._ownsProvider?.(name, provider);
  if (ownsProvider !== undefined) return ownsProvider;

  const scope = ctx.root.get('document') === document ? ctx.root : ctx;
  return scope.get(name, false) === provider;
}

export const documentPlugin: Plugin.Object = {
  name: 'provider.document',
  inject: [],
  provide: ['document'],
  apply(ctx) {
    ctx.effect(function* () {
      const value = new WorkspaceDocument((name, provider) => ctx.get(name, false) === provider);
      yield ctx.effect(
        () => () =>
          value.dispose((error) => {
            const events = ctx.get('mapEvents') as EventDispatcher | undefined;
            if (events) events.fire('error', { error });
            else ctx.logger.error(error);
          }),
      );
      const syncView = () => value.bindView(ctx.get('view'));
      yield ctx.on('internal/service', (name) => {
        if (name === 'view') syncView();
        if (name === 'source' && !ctx.get('source')) value._sourceConnection = null;
      });
      syncView();
      yield ctx.provide('document', value);
    });
  },
};
