import { defineComponent } from 'cordis';
import { MemoryAssetStore } from '../../../engine/snapshots/assets';
import { createWorkspacePersistence } from '../../../engine/snapshots/catalog';

export const archivePlugin = defineComponent({
  name: 'workspace.archive',
  provides: ['workspacePersistence'],
  inject: ['workspaceData'],
  apply(ctx) {
    const { catalog, caller, assets, readers, access } = ctx.workspaceData;
    ctx.provide(
      'workspacePersistence',
      createWorkspacePersistence(
        catalog,
        caller,
        assets ?? new MemoryAssetStore(),
        readers,
        access,
      ),
    );
  },
});
