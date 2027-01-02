import type { AssetRef } from '../../domain/snapshots/workspace';
import { EmapError } from '../../shared/emap-error';

/** Each transaction owns only the new paths it creates. */
export interface AssetTransaction {
  write(path: string, bytes: Uint8Array): Promise<void>;
  /** Make assets readable. Capture still has to recheck access before returning the manifest. */
  commit(): Promise<void>;
  /** Discard this transaction's writes, even if commit resolved or failed after storing them. */
  rollback(): Promise<void>;
}

/** Durable hosts can implement the same contract against project storage. */
export interface AssetStore {
  begin(): Promise<AssetTransaction>;
  read(path: string): Promise<Uint8Array>;
}

/** In-memory project storage with copy-on-read and publication after validation. */
export class MemoryAssetStore implements AssetStore {
  private readonly assets = new Map<string, Uint8Array>();

  async begin(): Promise<AssetTransaction> {
    const writes = new Map<string, Uint8Array>();
    let closed = false;
    return {
      write: async (path, bytes) => {
        if (closed || writes.has(path)) throw new EmapError('COMMIT_FAILED', 'Invalid asset write');
        writes.set(path, bytes.slice());
      },
      commit: async () => {
        if (closed) throw new EmapError('COMMIT_FAILED', 'Transaction ended');
        for (const key of writes.keys()) {
          if (this.assets.has(key)) throw new EmapError('VERSION_CONFLICT', 'Asset path in use');
        }
        closed = true;
        for (const [path, bytes] of writes) this.assets.set(path, bytes);
      },
      rollback: async () => {
        closed = true;
        for (const [path, bytes] of writes) {
          if (this.assets.get(path) === bytes) this.assets.delete(path);
        }
        writes.clear();
      },
    };
  }

  async read(path: string): Promise<Uint8Array> {
    const asset = this.assets.get(path);
    if (!asset) throw new EmapError('NOT_FOUND', `Missing local asset ${path}`);
    return asset.slice();
  }
}

export function localAsset(ref: AssetRef, format: string) {
  if (
    ref.kind !== 'asset' ||
    ref.format !== format ||
    !/^[a-z0-9._/-]+$/i.test(ref.path) ||
    ref.path.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    throw new EmapError('INVALID_INPUT', `Invalid ${format} asset`);
  }
  return ref;
}
