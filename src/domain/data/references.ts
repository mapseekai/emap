import type { FeatureId } from './dataset';

/** Logical identifiers are scoped to the workspace that resolved them. */
export interface SourceRef {
  readonly sourceId: string;
}

export interface SourceLayerRef extends SourceRef {
  readonly dataLayerId: string;
}

/** A stable row identity, independent of sort order, selection and display layers. */
export interface FeatureRef extends SourceLayerRef {
  readonly featureId: FeatureId;
}

export interface MapLayerRef {
  readonly instanceId: string;
  readonly layerId: string;
}

export interface DatasetRef {
  readonly datasetId: string;
}

export interface DataLayerRef extends DatasetRef {
  readonly dataLayerId: string;
}

/** Replacements invalidate the generation. Undo and redo advance the revision. */
export interface SnapshotRef extends DatasetRef {
  readonly generation: string;
  readonly revision: number;
}

export interface DataRevision extends SnapshotRef {
  readonly geometryRevision: number;
  readonly topologyRevision: number;
}

export interface LayerRevision {
  readonly rowRevision: number;
  readonly attributeRevision: number;
  readonly schemaRevision: number;
}

export interface TopologyRef extends DatasetRef {
  readonly generation: string;
  readonly topologyRevision: number;
}

/** A signed, oriented arc number. Reverse arc zero is -1. */
export interface ArcRef extends TopologyRef {
  readonly arcId: number;
}

/** Canonical forward arc and local vertex offset. */
export interface VertexRef extends ArcRef {
  readonly offset: number;
}

export interface NodeRef extends TopologyRef {
  readonly endpointId: number;
}

export interface PointVertexRef {
  readonly feature: FeatureRef;
  readonly snapshot: SnapshotRef;
  readonly geometryRevision: number;
  readonly pointIndex: number;
}

export type PickResult = { readonly layer: MapLayerRef } & (
  | {
      readonly kind: 'vector';
      readonly feature: FeatureRef;
      readonly vertex?: VertexRef | PointVertexRef;
    }
  | {
      readonly kind: 'raster';
      readonly sourceId: string;
      readonly col: number;
      readonly row: number;
      readonly samples: readonly number[];
    }
);

export interface Lease<T> {
  readonly value: T;
  release(): void;
}

export interface Cancellation {
  readonly aborted: boolean;
  onAbort(listener: () => void): () => void;
}

/** Read-only operations poll the standard aborted flag at bounded checkpoints. */
export interface ReadOptions {
  readonly signal?: Pick<Cancellation, 'aborted'>;
}
