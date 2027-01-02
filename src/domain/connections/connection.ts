/** Reopenable configuration. File assets and database profiles belong to the host. */
export type ConnectionConfig = {
  readonly id: string;
  readonly name: string;
} & (
  | { readonly type: 'file'; readonly assetId: string; readonly relatedAssets?: readonly string[] }
  | { readonly type: 'url'; readonly url: string; readonly credentialRef?: string }
  | {
      readonly type: 'database';
      readonly driver: string;
      readonly connectionId: string;
      readonly schema?: string;
    }
  | {
      readonly type: 'service';
      readonly protocol: string;
      readonly url: string;
      readonly credentialRef?: string;
    }
);

/** A catalog item, not a materialized data layer. */
export interface ResourceInfo {
  readonly id: string;
  readonly name: string;
  readonly type: 'vector' | 'table' | 'raster' | 'tile' | 'group';
  readonly extent?: readonly [number, number, number, number];
  readonly crs?: import('../geo/crs/crs').CRS;
}

/** Public connection state. Temporary sessions have no persistent identity. */
export type ConnectionStatus = 'idle' | 'opening' | 'ready' | 'disconnected' | 'error' | 'closed';

/** Lists available external resources without decoding any of them. */
export interface Connection {
  readonly config: ConnectionConfig;
  readonly status: ConnectionStatus;
  list(): Promise<readonly ResourceInfo[]>;
  close(): Promise<void>;
}

/** A single authorized open. Host drivers list resources before materialization. */
export interface ConnectionSession {
  /** Stage changes privately. An absent expected revision means create-only. */
  prepare?(
    bundle: import('./persistence').WriteBundle,
  ): Promise<import('./persistence').PreparedWrite>;
  /** Undefined identifies a definitively absent write. Inconclusive probes reject. */
  inspect?(requestId: string): Promise<import('./persistence').SaveReceipt | undefined>;
  list(): Promise<readonly ResourceInfo[]>;
  read(
    resourceId: string,
    signal?: import('../data/references').Cancellation,
  ): Promise<{
    readonly value: unknown;
    readonly externalRevision?: string;
    readonly complete: boolean;
  }>;
  close(): Promise<void>;
}

/** Session registration and explicit administrative control for the trusted host. */
export interface ConnectionService {
  register(
    config: ConnectionConfig,
    open: (config: ConnectionConfig) => Promise<ConnectionSession>,
  ): Connection;
  supportsWrite(connectionId: string): boolean;
  configurations(): readonly ConnectionConfig[];
  list(id: string): Promise<readonly ResourceInfo[]>;
  disconnect(id: string): Promise<void>;
  reconnect(id: string): Promise<void>;
  close(id: string): Promise<void>;
}
