import type { DataLayer, VectorDataset, XY } from '../../../domain/data/dataset';
import type { ComputeMemory } from '../../compute/memory';
import type { DatasetSpatialIndex, DatasetStyle, DatasetView } from '../geometry/dataset-painter';
import type { VectorLayerSpecification } from '../../../domain/style/specification';

export type VectorTileDecoder = (
  data: Uint8Array,
  spec: VectorLayerSpecification,
  project: (u: number, v: number) => XY,
) => VectorDataset | undefined | Promise<VectorDataset | undefined>;

export interface DatasetGpuPainter {
  readonly available: boolean;
  begin(view: DatasetView, pixelRatio?: number): boolean;
  draw(index: DatasetSpatialIndex, layer: DataLayer, view: DatasetView, style?: DatasetStyle): void;
  drawImage(
    image: CanvasImageSource,
    view: DatasetView,
    opacity?: number,
    smoothing?: boolean,
    immutable?: boolean,
  ): void;
  forgetImage(image: CanvasImageSource): void;
  end(): void;
  stats(): Record<string, unknown>;
  enableTiming(enabled: boolean): void;
  probeCompletion(): {
    readonly submitted?: Promise<void>;
    poll(): 'pending' | 'complete' | 'unavailable';
    dispose(): void;
  };
  dispose(): void;
}

export type SceneGpuFactory = (
  canvas: HTMLCanvasElement,
  backend: 'webgl2' | 'webgpu',
  invalidate: (reason?: 'geometry') => void,
  report: (error: Error) => void,
  budget?: number,
  memory?: ComputeMemory,
  restoring?: boolean,
) => Promise<DatasetGpuPainter>;
