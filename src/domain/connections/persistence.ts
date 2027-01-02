import type { SnapshotRef, ReadOptions } from '../data/references';
import type { ResourceLocator } from '../source/config';
import type { JsonData } from '../snapshots/workspace';

/** A write always addresses exactly one resource. An absent revision means create-only. */
export interface SaveTarget {
  readonly connectionId: string;
  readonly resourceId: string;
  readonly externalRevision?: string;
  readonly format?: string;
}

export interface SaveOptions extends ReadOptions {
  readonly format?: string;
}

/** A source-specific staged file group. Drivers commit all files together or decline the operation. */
export interface WriteBundle {
  readonly requestId: string;
  readonly sourceId: string;
  readonly snapshot: SnapshotRef;
  readonly target: SaveTarget;
  readonly files: readonly { readonly name: string; readonly content: Uint8Array }[];
}

/** The driver returns a stable receipt that the host can look up after transport failure. */
export interface SaveReceipt {
  readonly requestId: string;
  readonly resourceId: string;
  readonly externalRevision: string;
}

export interface PreparedWrite {
  /** Performs a single atomic compare-and-swap against the staged external revision. */
  commit(): Promise<SaveReceipt>;
  rollback(): Promise<void>;
}

/** Provenance of the original input. These locators never select the current save target. */
export interface Origin {
  readonly format: string;
  /** Base names of the input files, without local directory names. */
  readonly files?: readonly string[];
  readonly resources: readonly ResourceLocator[];
  readonly time: string;
}

export interface Lineage {
  readonly operation: string;
  readonly version: string;
  readonly inputs: readonly {
    readonly sourceId: string;
    readonly dataLayerId: string;
    readonly snapshot: SnapshotRef;
  }[];
  readonly parameters: JsonData;
}

export interface PersistenceStatus {
  readonly pending: boolean;
  readonly target?: SaveTarget;
  readonly unresolvedRequest?: string;
  readonly saved?: SnapshotRef;
  readonly origin?: Origin;
  readonly lineage: readonly Lineage[];
}

/** External writes, local refreshes and copy-only exports have independent commit semantics. */
export interface PersistenceService {
  save(sourceId: string, options?: SaveOptions): Promise<SaveReceipt>;
  saveAs(sourceId: string, target: SaveTarget, options?: SaveOptions): Promise<SaveReceipt>;
  exportCopy(sourceId: string, options?: SaveOptions): Promise<WriteBundle['files']>;
  refresh(sourceId: string, options?: SaveOptions): Promise<void>;
  reconcile(sourceId: string): Promise<SaveReceipt | undefined>;
  status(sourceId: string): PersistenceStatus;
}
