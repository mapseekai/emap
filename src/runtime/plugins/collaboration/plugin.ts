import { defineComponent } from 'cordis';
import { publish } from '../../composition/services';

import type {
  CollaborationOptions,
  CollaborationService,
} from '../../../domain/collaboration/protocol';
import { createCollaborationReplica } from '../../../engine/collaboration/replica';

declare module 'cordis' {
  interface Context {
    collaboration: CollaborationService;
  }
}

/** One explicitly installed undo coordinator and transport subscription per participating workspace. */
export function collaborationPlugin(options: CollaborationOptions) {
  return defineComponent({
    name: 'workspace.collaboration',
    provides: ['collaboration'],
    inject: ['workspaceData', 'mutationCoordinator'],
    apply(ctx) {
      if (ctx.get('history')) throw new Error('Choose either local history or collaborative undo');
      const { catalog, caller } = ctx.workspaceData;
      const replica = createCollaborationReplica({
        ...options,
        catalog,
        apply: (request, context) => ctx.mutationCoordinator.apply(caller, request, context),
      });
      ctx.effect(() => () => replica.dispose());
      publish(ctx, 'collaboration', replica);
    },
  });
}
