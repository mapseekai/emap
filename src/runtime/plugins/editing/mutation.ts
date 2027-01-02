import { defineComponent } from 'cordis';
import { EmapError } from '../../../shared/emap-error';
import { type HistoryOptions, WorkspaceHistory } from '../../../engine/editing/history';
import { MutationCoordinator } from '../../../engine/editing/mutation';
import { publishFor } from '../../composition/services';

declare module 'cordis' {
  interface Context {
    /** @internal */
    mutationCoordinator: MutationCoordinator;
  }
}

export const mutationPlugin = defineComponent({
  name: 'workspace.mutation',
  provides: ['mutation', 'attributes'],
  inject: ['workspaceData'],
  apply(ctx) {
    const { catalog, access, sources } = ctx.workspaceData;
    const coordinator = new MutationCoordinator(catalog, ctx.workspaceData.datasetResolver);
    ctx.effect(() => () => coordinator.dispose());
    ctx.provide('mutationCoordinator', coordinator);
    publishFor(ctx, 'mutation', (token) => coordinator.bind(access.caller(token)));
    publishFor(ctx, 'attributes', (token) => {
      const caller = access.caller(token);
      const read = sources.bind(caller);
      return {
        get: (ref) => read.getProperties(ref),
        fields: (layer) => read.getFields(layer),
        update: (target, set, unset) =>
          coordinator.apply(caller, {
            base: [coordinator.snapshot(caller, target)],
            changes: [{ type: 'attribute.update', target, set, unset }],
          }),
      };
    });
  },
});

export function createHistoryPlugin(options?: HistoryOptions) {
  return defineComponent({
    name: 'workspace.history',
    provides: ['history'],
    inject: ['workspaceData', 'mutationCoordinator'],
    apply(ctx) {
      if (ctx.get('collaboration'))
        throw new EmapError('RESOURCE_IN_USE', 'Another history coordinator is active');
      const { catalog, access } = ctx.workspaceData;
      const history = new WorkspaceHistory(catalog, options);
      ctx.effect(() => () => history.dispose());
      publishFor(ctx, 'history', (token) => history.bind(access.caller(token)));
    },
  });
}
export const historyPlugin = createHistoryPlugin();
