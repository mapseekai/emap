import type { ExportSnapshotOptions, LoadSnapshotOptions } from '../../../engine/map/types';

export interface SnapshotContract {
  exportSnapshot(opts?: ExportSnapshotOptions): Promise<Blob>;
  loadSnapshot(
    input: Blob | Uint8Array | ArrayBuffer,
    opts?: LoadSnapshotOptions,
  ): Promise<string[]>;
}
