import type { EditMode } from '../../map/edit-state-store';
import type { OpResult } from '../../../shared/op-result';
import { bindEditorKeydown } from '../edit-keyboard';
import type { EditHandlerHost } from './edit-handler-host';

export function bindModalEdit(
  host: EditHandlerHost,
  mode: EditMode,
  exit: () => void,
  keydown: (event: KeyboardEvent) => void,
): () => void {
  const modeChanged = (event: { mode: EditMode }) => {
    if ((host.getEditMode?.() ?? event.mode) !== mode) exit();
  };
  host.on('editmodechange', modeChanged);
  const unbindKeys = bindEditorKeydown(host, keydown);
  return () => {
    host.off('editmodechange', modeChanged);
    unbindKeys();
  };
}

export class SketchSubmission {
  private generation = 0;
  private pending: number | undefined;

  constructor(private readonly host: Pick<EditHandlerHost, 'fire' | 'render'>) {}

  get busy(): boolean {
    return this.pending === this.generation;
  }

  reset(): void {
    this.generation++;
  }

  async submit(operation: () => Promise<OpResult<unknown>>): Promise<void> {
    if (this.busy) return;
    const generation = this.generation;
    this.pending = generation;
    try {
      const result = await operation();
      if (generation === this.generation && !result.ok) {
        this.host.fire('error', { error: result.error });
      }
    } finally {
      if (this.pending === generation) this.pending = undefined;
      if (generation === this.generation) this.host.render();
    }
  }
}
