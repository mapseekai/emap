import {
  bumpEditVersion,
  type MapshaperDataset,
  type MapshaperLayer,
} from '../../shared/types/mapshaper-types';
import type { CorePainter } from './painter';

type PainterLayerContext = NonNullable<Parameters<NonNullable<CorePainter['setLayerContext']>>[0]>;

export const LAYER_BITMAP_KEY = Symbol('layerBitmapKey');

export class LayerBitmapRevision {
  constructor(
    readonly vertexSeries = Symbol(),
    readonly deleteSeries = Symbol(),
  ) {}
}

export interface LayerPresentationContext extends PainterLayerContext {
  readonly [LAYER_BITMAP_KEY]?: readonly [
    revision: LayerBitmapRevision,
    layer: MapshaperLayer | null,
    style: string,
  ];
}

const vertexMoveRevisions = new WeakMap<
  MapshaperDataset,
  { revision: number; bitmapRevision: number }
>();

export function bitmapRevisionFor(dataset: MapshaperDataset): number {
  const revision = dataset.editVersion ?? 0;
  const move = vertexMoveRevisions.get(dataset);
  return move?.revision === revision ? move.bitmapRevision : revision;
}

export function bumpVertexMoveVersion(dataset: MapshaperDataset): void {
  const bitmapRevision = bitmapRevisionFor(dataset);
  bumpEditVersion(dataset);
  vertexMoveRevisions.set(dataset, { revision: dataset.editVersion ?? 0, bitmapRevision });
}
