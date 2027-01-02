import { defineComponent } from 'cordis';
import type { VectorFormat } from '../../../engine/data/vector-formats';

export type { VectorFormat };

/** Add one file codec to a workspace. Disposing the handle aborts pending codec calls. */
export function vectorFormatPlugin(format: VectorFormat) {
  return defineComponent({
    name: 'workspace.format.' + format.name,
    inject: ['workspaceData'],
    apply(ctx) {
      ctx.effect(() => ctx.workspaceData.formats.register(format));
    },
  });
}
