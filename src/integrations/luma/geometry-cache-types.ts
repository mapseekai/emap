import type { FillRangeIndex } from '../../engine/rendering/luma/fill-ranges';
import type { GeometryHandoffGroup } from '../../engine/rendering/luma/geometry-handoff';
import type { VertexGeometryEdits } from '../../engine/rendering/layer-presentation';
import type {
  GeometryInput,
  GeometryJob,
  GeometryPartition,
} from '../../engine/rendering/luma/geometry-jobs';
import type { GeometryResult } from '../../engine/rendering/luma/geometry-packet';
import type { PathRangeIndex } from '../../engine/rendering/luma/path-ranges';
import type { GpuMesh } from './gpu-mesh';

export interface GeometryOwner {
  id: string;
  sourceId: string;
  revision: number;
  content?: string;
  sourceSelection?: boolean;
  vertexEdits?: VertexGeometryEdits;
}

export interface GeometryPlan {
  key: string;
  sourceId: string;
  controller: AbortController;
  promise: Promise<GeometryPartition>;
  count: number;
  boundsBytes: number;
  revision: number;
  vertexEdits?: VertexGeometryEdits;
  used: number;
  ready: boolean;
}

export interface GeometryEntry {
  id: string;
  family: string;
  partition: string;
  owner: GeometryOwner;
  job: GeometryJob;
  state: 'queued' | 'building' | 'ready' | 'error';
  meshes: GpuMesh[];
  ranges: (PathRangeIndex | undefined)[];
  screenSpace: boolean;
  screenView?: readonly [number, number, number, number];
  screenDetail?: {
    interval: number;
    resolution: readonly [number, number];
    revision: number;
  };
  fillRanges: (FillRangeIndex | undefined)[];
  memberRanges?: (Uint32Array | undefined)[];
  fallback?: GeometryEntry;
  bytes: number;
  used: number;
  screenStats?: GeometryResult['screenStats'];
  preparationMs?: number;
  retentionPriority?: number;
  error?: Error;
  requiredBytes?: number;
  coverage?: { bounds: NonNullable<GeometryInput['storageBounds']>; interval: number };
}

export interface GeometryRequest {
  slot?: number;
  selectionKey?: string;
  vertexRevision?: number;
  input: GeometryInput;
  owner: GeometryOwner;
  plan: GeometryPlan;
  controller: AbortController;
  key: string;
  entries: GeometryEntry[] | null;
  fallback?: GeometryEntry[];
  fallbackChunks?: Map<number, GeometryEntry[]>;
  fallbackGroups?: GeometryHandoffGroup[];
  error?: Error;
  requiredMetadataBytes?: number;
  frame: number;
  cursor: number;
}
