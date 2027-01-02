import type { Change, CommitOutcome } from '../edit/changes';

/** A sender-local sequence, applied only after all declared predecessors. */
export interface ReplicaClock {
  readonly author: string;
  readonly sequence: number;
}

/** The baseline identifies a common asset, not local workspace generations. */
export interface CollaborationEnvelope extends ReplicaClock {
  readonly version: 1;
  readonly baselineId: string;
  readonly changeId: string;
  readonly parents: readonly ReplicaClock[];
  readonly changes: readonly Change[];
  readonly preconditions: readonly string[];
  readonly undoOf?: string;
}

/** Acknowledged deliveries can be dropped safely even if the transport echoes frames. */
export type DeliveryResult =
  | { readonly status: 'applied'; readonly changeId: string; readonly outcome: CommitOutcome }
  | {
      readonly status: 'waiting';
      readonly changeId: string;
      readonly missing: readonly ReplicaClock[];
    }
  | { readonly status: 'conflict'; readonly changeId: string; readonly reason: string };

/** Hosts own connectivity, peer authentication, persistence, and optional asset transfer. */
export interface CollaborationTransport {
  send(message: CollaborationEnvelope): Promise<void>;
  subscribe(listener: (message: CollaborationEnvelope) => Promise<DeliveryResult>): () => void;
}

/** Exactly one coordinator captures local commits and publishes compensating undo. */
export interface CollaborationService {
  apply(changes: readonly Change[]): Promise<CommitOutcome>;
  receive(message: CollaborationEnvelope): Promise<DeliveryResult>;
  reconnect(): Promise<void>;
  undo(): Promise<boolean>;
  dispose(): void;
}

/** The host chooses a common immutable snapshot identity for all participating replicas. */
export interface CollaborationOptions {
  readonly author: string;
  readonly baselineId: string;
  readonly transport: CollaborationTransport;
  readonly onError?: (error: unknown) => void;
  readonly onDelivery?: (result: DeliveryResult) => void;
  readonly pendingLimit?: number;
}
