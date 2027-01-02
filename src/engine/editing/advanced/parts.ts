import type { XY } from '../../../domain/data/dataset';
import type { AdvancedEdit } from '../../../domain/edit/advanced';
import type { PathEditOperations } from '../../../domain/edit/path-operations';
import type { ArcCollection, PathLayer, PathShape } from '../../../shared/types/mapshaper-types';
import {
  isFiniteCoordinate,
  shapeSegments,
  shoelaceArea,
  validatePolygon,
} from '../../map/ops/geometry-2d';
import { collectPolygonExteriors } from '../../map/ops/reshape-selected-polygon';
import { checkBoundary, readSketch } from './sketch';

interface PartTarget {
  row: number;
  part: number;
  shape: PathShape;
}

type PartProbe = Extract<AdvancedEdit, { point: XY }>;

export function addHole(
  layer: PathLayer,
  arcs: ArcCollection,
  adapter: PathEditOperations,
  ring: XY[],
) {
  const path = readSketch(ring, true);
  if (shoelaceArea(path) < 0) path.reverse();
  let match: { shape: PathShape; row: number } | undefined;
  const [x, y] = path[0];
  for (const [row, shape] of (layer.shapes ?? []).entries()) {
    if (!shape?.length || !adapter.testPointInPolygon(x, y, shape, arcs)) continue;
    checkBoundary(path, shape, arcs);
    if (match) throw new RangeError('Ambiguous ring host');
    match = { row, shape };
  }
  if (!match) throw new RangeError('Expected strict containment inside one polygon');
  const changed = [...match.shape, [adapter.appendArc(arcs, path)]];
  validatePolygon(changed, arcs, adapter);
  return { row: match.row, shape: changed };
}

export function appendPart(
  layer: PathLayer,
  arcs: ArcCollection,
  adapter: PathEditOperations,
  row: number,
  coordinates: XY[],
): PathShape {
  const shape = layer.shapes?.[row];
  if (!shape) throw new RangeError('Expected existing geometry');
  const polygon = layer.geometry_type === 'polygon';
  const path = readSketch(coordinates, polygon);
  checkBoundary(path, shape, arcs);
  if (polygon && shoelaceArea(path) > 0) path.reverse();
  const changed = [...shape, [adapter.appendArc(arcs, path)]];
  if (polygon) validatePolygon(changed, arcs, adapter);
  return changed;
}

function lineDistance(
  part: number[],
  arcs: ArcCollection,
  point: XY,
  adapter: PathEditOperations,
): number {
  let min = Infinity;
  for (const [a, b] of shapeSegments([part], arcs)) {
    const xy = adapter.findClosestPointOnSeg(point[0], point[1], a[0], a[1], b[0], b[1], 0);
    min = Math.min(min, Math.hypot(point[0] - xy[0], point[1] - xy[1]));
  }
  return min;
}

function locatePart(
  layer: PathLayer,
  arcs: ArcCollection,
  adapter: PathEditOperations,
  input: PartProbe,
): PartTarget {
  if (!isFiniteCoordinate(input.point)) throw new RangeError('Invalid location');
  const tolerance = input.type === 'deletePart' ? (input.tolerance ?? 0) : 0;
  if (!Number.isFinite(tolerance) || tolerance < 0)
    throw new RangeError('Invalid search tolerance');
  const [x, y] = input.point;
  let best: PartTarget | undefined;
  let distance = Infinity;
  let tied = false;
  for (const [row, shape] of (layer.shapes ?? []).entries()) {
    if (!shape) continue;
    for (let part = 0; part < shape.length; part++) {
      const ids = shape[part];
      let score = 0;
      if (layer.geometry_type === 'polygon') {
        if (adapter.testPointInRing(x, y, ids, arcs) !== 1) continue;
        score = Math.abs(adapter.getShapeArea([ids], arcs));
      } else {
        score = lineDistance(ids, arcs, input.point, adapter);
        if (score > tolerance) continue;
      }
      if (score < distance) {
        best = { row, shape, part };
        distance = score;
        tied = false;
      } else if (score === distance) tied = true;
    }
  }
  if (!best || tied) throw new RangeError('Location must resolve a single part');
  return best;
}

export function editPart(
  layer: PathLayer,
  arcs: ArcCollection,
  adapter: PathEditOperations,
  input: PartProbe,
) {
  const { shape, part, row } = locatePart(layer, arcs, adapter, input);
  const remove = new Set([part]);
  if (layer.geometry_type === 'polygon') {
    const parts = collectPolygonExteriors(shape, arcs, adapter);
    const shell = parts.find((entry) => entry.exteriorIndex === part);
    if (input.type === 'deletePart') {
      if (!shell) throw new RangeError('Use deleteRing for interior rings');
      for (const hole of shell.holeIndexes) remove.add(hole);
    } else {
      if (!parts.some((entry) => entry.holeIndexes.includes(part)))
        throw new RangeError('Expected a polygon hole');
      if (input.type === 'fillRing') {
        const reversed = shape[part]
          .slice()
          .reverse()
          .map((id) => ~id);
        return { row, shape: [reversed], insert: true };
      }
    }
  }
  const retained = shape.filter((_part, index) => !remove.has(index));
  return { row, shape: retained, insert: false };
}
