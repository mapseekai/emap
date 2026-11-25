import type {
  ArcCollection,
  ArcVertexData,
  PathShape,
} from '../../../shared/types/mapshaper-types';
import type { EditHandlerHost } from './edit-handler-host';
import { projectPointOnSegment } from '../../../domain/geo/segment-projection';
import type { SketchSnapTarget } from './sketch-session';

export interface PathSnapContext {
  arcs: ArcCollection;
  vertexData: ArcVertexData;
  arcIds: readonly number[];
}

export function collectPathShapeArcIds(
  shape: unknown,
  id: number,
  shapeCount: number,
  vertexData: ArcVertexData,
  arcIds: Set<number>,
): shape is PathShape {
  if (
    !Number.isInteger(id) ||
    id < 0 ||
    id >= shapeCount ||
    !Array.isArray(shape) ||
    shape.length === 0
  )
    return false;
  for (let partIndex = 0; partIndex < shape.length; partIndex++) {
    if (!(partIndex in shape)) return false;
    const part: unknown = shape[partIndex];
    if (!Array.isArray(part) || part.length === 0) return false;
    for (let arcIndex = 0; arcIndex < part.length; arcIndex++) {
      if (!(arcIndex in part)) return false;
      const raw: unknown = part[arcIndex];
      if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) return false;
      const arcId = raw < 0 ? -raw - 1 : raw;
      if (arcId < 0 || arcId >= vertexData.nn.length) return false;
      arcIds.add(arcId);
    }
  }
  return true;
}

export function isValidPathArc(arcId: number, vertexData: ArcVertexData): boolean {
  const start = vertexData.ii[arcId];
  const count = vertexData.nn[arcId];
  if (!Number.isInteger(start) || !Number.isInteger(count) || count < 2) return false;
  if (start < 0 || start + count > vertexData.xx.length || vertexData.yy.length < start + count)
    return false;
  for (let index = start; index < start + count; index++) {
    if (!Number.isFinite(vertexData.xx[index]) || !Number.isFinite(vertexData.yy[index]))
      return false;
  }
  return true;
}

type SnapMap = Pick<EditHandlerHost, 'project' | 'unproject'>;

function snapBounds(map: SnapMap, px: number, py: number, threshold: number) {
  const c0 = map.unproject(px - threshold, py - threshold);
  const c1 = map.unproject(px + threshold, py + threshold);
  return {
    minX: Math.min(c0[0], c1[0]),
    maxX: Math.max(c0[0], c1[0]),
    minY: Math.min(c0[1], c1[1]),
    maxY: Math.max(c0[1], c1[1]),
  };
}

function closestVertex(
  map: SnapMap,
  px: number,
  py: number,
  threshold: number,
  { minX, maxX, minY, maxY }: ReturnType<typeof snapBounds>,
  { vertexData, arcIds }: Pick<PathSnapContext, 'vertexData' | 'arcIds'>,
): { target: SketchSnapTarget | null; distance: number } {
  let distance = threshold;
  let target: SketchSnapTarget | null = null;
  for (const arcId of arcIds) {
    const start = vertexData.ii[arcId];
    const count = vertexData.nn[arcId];
    if (!Number.isInteger(start) || !Number.isInteger(count)) continue;
    for (let index = start; index < start + count; index++) {
      const coord: [number, number] = [vertexData.xx[index]!, vertexData.yy[index]!];
      if (coord[0] < minX || coord[0] > maxX || coord[1] < minY || coord[1] > maxY) continue;
      const projected = map.project(coord[0], coord[1]);
      const next = Math.hypot(projected[0] - px, projected[1] - py);
      if (next < distance) {
        distance = next;
        target = { coord, kind: 'vertex' };
      }
    }
  }
  return { target, distance };
}

export function findPathVertexSnapTarget(
  map: SnapMap,
  px: number,
  py: number,
  threshold: number,
  context: Pick<PathSnapContext, 'vertexData' | 'arcIds'>,
): SketchSnapTarget | null {
  return closestVertex(map, px, py, threshold, snapBounds(map, px, py, threshold), context).target;
}

export function findPathSnapTarget(
  map: SnapMap,
  px: number,
  py: number,
  threshold: number,
  context: PathSnapContext,
): SketchSnapTarget | null {
  const bounds = snapBounds(map, px, py, threshold);
  const { minX, maxX, minY, maxY } = bounds;
  const { arcs, arcIds } = context;
  let { target, distance } = closestVertex(map, px, py, threshold, bounds, context);
  if (!arcs.forEachArcSegment) return target;
  for (const arcId of arcIds) {
    arcs.forEachArcSegment(arcId, (i, j, xx, yy) => {
      const ax = xx[i];
      const ay = yy[i];
      const bx = xx[j];
      const by = yy[j];
      if (
        Math.max(ax, bx) < minX ||
        Math.min(ax, bx) > maxX ||
        Math.max(ay, by) < minY ||
        Math.min(ay, by) > maxY
      )
        return;
      const projected = projectPointOnSegment([px, py], map.project(ax, ay), map.project(bx, by));
      if (projected.dist >= distance) return;
      distance = projected.dist;
      target = { coord: map.unproject(projected.point[0], projected.point[1]), kind: 'edge' };
    });
  }
  return target;
}
