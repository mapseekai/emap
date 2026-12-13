import { findArcIdForVertex } from '../../domain/edit/commands/_shared';
import {
  bumpEditVersion,
  type ArcCollection,
  type MapshaperDataset,
  type MapshaperLayer,
} from '../../shared/types/mapshaper-types';
import type { CorePainter } from './painter';

type PainterLayerContext = NonNullable<Parameters<NonNullable<CorePainter['setLayerContext']>>[0]>;

export const LAYER_BITMAP_KEY = Symbol('layerBitmapKey');
export const LAYER_VERTEX_EDITS = Symbol('layerVertexEdits');

export class LayerBitmapRevision {
  readonly deleteSeries: symbol;
  readonly followsFeatureDelete: boolean;

  constructor(
    readonly vertexSeries = Symbol(),
    deleteSeries?: symbol,
  ) {
    this.deleteSeries = deleteSeries ?? Symbol();
    this.followsFeatureDelete = deleteSeries !== undefined;
  }
}

export interface LayerPresentationContext extends PainterLayerContext {
  readonly [LAYER_BITMAP_KEY]?: readonly [
    revision: LayerBitmapRevision,
    layer: MapshaperLayer | null,
    style: string,
  ];
  readonly [LAYER_VERTEX_EDITS]?: VertexGeometryEdits;
}

interface ArcEdit {
  readonly revision: number;
  readonly bounds: readonly [number, number, number, number];
}

/** Coordinate changes within one topology revision. Bounds include earlier positions. */
export interface VertexGeometryEdits {
  readonly arcs: ArcCollection;
  readonly changes: Map<number, ArcEdit>;
  revision: number;
}

interface VertexMoveRevision {
  revision: number;
  bitmapRevision: number;
  geometry?: VertexGeometryEdits;
}

const vertexMoveRevisions = new WeakMap<MapshaperDataset, VertexMoveRevision>();

/** Returns the current coordinate edit series for the original source arcs. */
export function vertexGeometryEditsFor(
  dataset: MapshaperDataset,
  arcs: ArcCollection | undefined,
): VertexGeometryEdits | undefined {
  if (!arcs || dataset.arcs !== arcs || !arcs.getVertexData?.().bb) return undefined;
  const revision = dataset.editVersion ?? 0;
  let entry = vertexMoveRevisions.get(dataset);
  if (entry?.revision !== revision) {
    entry = { revision, bitmapRevision: revision };
    vertexMoveRevisions.set(dataset, entry);
  }
  if (entry.geometry?.arcs !== arcs) entry.geometry = { arcs, revision: 0, changes: new Map() };
  return entry.geometry;
}

/** Records affected arcs before moving their vertices in place. */
export function recordVertexMove(
  dataset: MapshaperDataset | undefined,
  arcs: ArcCollection,
  vertexIds: readonly number[],
  to: readonly [number, number],
): boolean {
  if (!dataset || dataset.arcs !== arcs) return false;
  const data = arcs.getVertexData?.();
  if (!data?.bb) return false;
  const ids = new Set<number>();
  for (const id of vertexIds) {
    if (data.xx[id] === to[0] && data.yy[id] === to[1]) continue;
    const arc = findArcIdForVertex(id, data);
    if (arc < 0) return false;
    ids.add(arc);
  }
  if (ids.size === 0) return true;
  const edits = vertexGeometryEditsFor(dataset, arcs);
  if (!edits) return false;
  const revision = ++edits.revision;
  for (const arc of ids) {
    const at = arc * 4;
    const { bb } = data;
    const prior = edits.changes.get(arc)?.bounds;
    edits.changes.set(arc, {
      revision,
      bounds: [
        Math.min(prior?.[0] ?? Infinity, bb[at], to[0]),
        Math.min(prior?.[1] ?? Infinity, bb[at + 1], to[1]),
        Math.max(prior?.[2] ?? -Infinity, bb[at + 2], to[0]),
        Math.max(prior?.[3] ?? -Infinity, bb[at + 3], to[1]),
      ],
    });
  }
  return true;
}

export function bitmapRevisionFor(dataset: MapshaperDataset): number {
  const revision = dataset.editVersion ?? 0;
  const move = vertexMoveRevisions.get(dataset);
  return move?.revision === revision ? move.bitmapRevision : revision;
}

export function bumpVertexMoveVersion(dataset: MapshaperDataset): void {
  const bitmapRevision = bitmapRevisionFor(dataset);
  const move = vertexMoveRevisions.get(dataset);
  const geometry = move?.revision === (dataset.editVersion ?? 0) ? move.geometry : undefined;
  bumpEditVersion(dataset);
  vertexMoveRevisions.set(dataset, {
    revision: dataset.editVersion ?? 0,
    bitmapRevision,
    geometry,
  });
}
