import { exportSnapshotFromSources, unpackSnapshot } from '../../map/snapshot';
import { type ExportSnapshotOptions, type LoadSnapshotOptions } from '../../map/types';
import type { DocumentContract as WorkspaceDocument } from '../../../runtime/services/contracts/document';
import type { SourceContract as SourceServiceImpl } from '../../../runtime/services/contracts/source';

interface Dependencies {
  document: Pick<WorkspaceDocument, '_sources'>;
  signal: AbortSignal;
  source: Pick<SourceServiceImpl, '_restoreSnapshot'>;
}

export class SnapshotServiceImpl {
  public async exportSnapshot(opts: ExportSnapshotOptions = {}): Promise<Blob> {
    return exportSnapshotFromSources(this.deps.document._sources, opts);
  }

  public async loadSnapshot(
    input: Blob | Uint8Array | ArrayBuffer,
    opts: LoadSnapshotOptions = {},
  ): Promise<string[]> {
    const replace = opts.replace !== false;
    const snapshot = await unpackSnapshot(input, opts);
    return this.deps.source._restoreSnapshot(snapshot, replace, this.deps.signal);
  }

  constructor(private readonly deps: Dependencies) {}
}
