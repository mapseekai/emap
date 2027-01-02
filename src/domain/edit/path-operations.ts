import type {
  ArcCollection,
  MapshaperDataset,
  PathShape,
} from '../../shared/types/mapshaper-types';
import type { XY } from '../data/dataset';

/** A cut at a segment's starting vertex i in the session's private arc storage. */
export interface ArcCutPoint {
  x: number;
  y: number;
  i: number;
}

/** Geometry primitives allowed to mutate an isolated path editing session. */
export interface PathEditOperations {
  appendEmptyArc(arcs: ArcCollection): void;
  appendVertex(arcs: ArcCollection, point: XY): void;
  appendArc(arcs: ArcCollection, points: readonly (readonly [number, number])[]): number;
  deleteLastArc(arcs: ArcCollection): void;
  forEachSegmentInShape(
    shape: PathShape,
    arcs: ArcCollection,
    visit: (i: number, j: number, xx: Float64Array, yy: Float64Array) => void,
  ): void;
  findClosestPointOnSeg(
    px: number,
    py: number,
    ax: number,
    ay: number,
    bx: number,
    by: number,
    tolerance: number,
  ): XY;
  addIntersectionCuts(
    dataset: MapshaperDataset,
    options: { no_snap: boolean; rebuild_topology: boolean },
  ): void;
  insertCutPoints(dataset: MapshaperDataset, points: ArcCutPoint[]): void;
  buildPolygonMosaic(arcs: ArcCollection, arcIds: ReadonlySet<number>): PathShape[];
  getShapeArea(shape: PathShape, arcs: ArcCollection): number;
  getShapePerimeter(shape: PathShape, arcs: ArcCollection): number;
  getShapeAnchor(shape: PathShape, arcs: ArcCollection): XY | null;
  testPointInPolygon(x: number, y: number, shape: PathShape, arcs: ArcCollection): boolean;
  testPointInRing(x: number, y: number, ring: number[], arcs: ArcCollection): number;
  exportPathData(
    shape: PathShape,
    arcs: ArcCollection,
    type: 'polygon',
  ): { pathData: ReadonlyArray<{ area?: number }> };
}

export interface PathEditSession {
  readonly copy: MapshaperDataset;
  readonly adapter: PathEditOperations;
  dissolve(rows: readonly number[]): Promise<MapshaperDataset>;
}
