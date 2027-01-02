import { defineComponent } from 'cordis';
import {
  createWorkspaceSnapshotService,
  type WorkspacePersistence,
} from '../../../engine/snapshots/workspace';
import { publish } from '../../composition/services';

declare module 'cordis' {
  interface Context {
    /** @internal */
    workspacePersistence: WorkspacePersistence;
  }
}

/** Installs the workspace snapshot API only in the local workspace scope. */
export const snapshotPlugin = defineComponent({
  name: 'workspaceSnapshot',
  provides: ['snapshot'],
  inject: ['workspacePersistence'],
  apply(ctx) {
    const snapshot = createWorkspaceSnapshotService(
      ctx.workspacePersistence,
      () => ctx.fiber.isReady,
    );
    ctx.provide('workspaceSnapshot', snapshot);
    publish(ctx, 'snapshot', snapshot);
  },
});
