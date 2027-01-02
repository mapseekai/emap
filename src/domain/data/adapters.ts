import type { MapshaperDataset } from '../../shared/types/mapshaper-types';
import type { PathEditSession } from '../edit/path-operations';
import type { CRS } from '../geo/crs/crs';
import type { ArcCollection, DataLayer, PathShapes, VectorDataset } from './dataset';

export interface TopologyInput {
  layer: Extract<DataLayer, { geometry_type: 'polyline' | 'polygon' }>;
  arcs?: ArcCollection;
  splitContacts?: boolean;
}

export interface BuiltTopology {
  /** Exclusive full-resolution columns. The domain derives offsets and bounds when accepting them. */
  arcs: Pick<ArcCollection, 'nn' | 'xx' | 'yy'>;
  shapesByLayer: ReadonlyMap<string, PathShapes>;
}

export interface TopologyBuilder {
  build(input: readonly TopologyInput[], signal?: AbortSignal): Promise<BuiltTopology>;
  prefetch?(): void;
}

export interface VectorComponent {
  filename: string;
  content: string | Uint8Array;
}

export interface VectorCodecs {
  read(
    files: ReadonlyMap<string, VectorComponent>,
    format: string,
    encoding?: string,
    signal?: AbortSignal,
  ): Promise<MapshaperDataset[]>;
  stage(
    input: MapshaperDataset,
    options: { sourceId: string; layerId: string; name: string; idField?: string; format?: string },
  ): { layers: DataLayer[]; arcs?: ArcCollection };
  write(
    dataset: VectorDataset,
    format: string,
    encoding?: string,
  ): Promise<Array<{ name: string; content: Uint8Array }>>;
}

export type XYTransform = (xx: Float64Array, yy: Float64Array, signal?: AbortSignal) => void;

export interface TableProvider {
  load(signal?: AbortSignal): Promise<void>;
  install(layers: DataLayer[]): void;
}

export interface DataAdapters {
  readonly tables?: TableProvider;
  readonly topology: TopologyBuilder;
  projection(): Promise<{ createXYTransform: (from: CRS, to: CRS) => XYTransform }>;
  codecs(): Promise<VectorCodecs>;
  editPaths(dataset: VectorDataset, layer: DataLayer): Promise<PathEditSession>;
}
