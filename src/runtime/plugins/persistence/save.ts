import { defineComponent } from 'cordis';
import { PersistenceController } from '../../../engine/connections/persistence';
import { publishFor } from '../../composition/services';
import type { WorkspaceData } from '../workspace/data';

/** Installs conditional vector writes. Each public view is bound to its own access lease. */
export const persistencePlugin = defineComponent({
  name: 'workspace.persistence',
  provides: ['persistence'],
  inject: ['workspaceData'],
  apply(ctx) {
    const data: WorkspaceData = ctx.workspaceData;
    const controller = new PersistenceController(data.catalog, data.readers);
    ctx.effect(() => () => controller.dispose());
    publishFor(ctx, 'persistence', (caller) => controller.bind(data.access.caller(caller)));
  },
});
