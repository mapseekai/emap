import type { XY } from '../../../domain/data/dataset';
import type { PathEditOperations } from '../../../domain/edit/path-operations';
import type {
  ArcCollection,
  PathLayer,
  PathShape,
  MapshaperDataset,
} from '../../../shared/types/mapshaper-types';
import {
  isFiniteCoordinateList,
  normalizeConsecutiveCoordinates,
  SegmentConflictIndex,
  shapeSegments,
  shoelaceArea,
  unsignedArcId,
  type Coordinate,
} from '../../map/ops/geometry-2d';

export function readSketch(points: readonly XY[], close = false): XY[] {
  if (!isFiniteCoordinateList(points)) throw new RangeError('Expected finite XY coordinates');
  const path = normalizeConsecutiveCoordinates(points).map(([x, y]): XY => [x, y]);
  if (path.length < 2) throw new RangeError('Expected at least two distinct coordinates');
  const first = path[0];
  const last = path[path.length - 1];
  if (close) {
    if (first[0] !== last[0] || first[1] !== last[1]) path.push([first[0], first[1]]);
    if (path.length < 4 || !shoelaceArea(path)) throw new RangeError('Ring has no area');
  }
  const segments = path.slice(1).map((end, i): [Coordinate, Coordinate] => [path[i], end]);
  if (new SegmentConflictIndex([segments], close).hasConflict())
    throw new RangeError('Sketch self-intersects');
  return path;
}

export function completeFaces(
  dataset: MapshaperDataset,
  layer: PathLayer,
  line: XY[],
  adapter: PathEditOperations,
): Array<{ shape: PathShape; origin?: number }> {
  const arcs = dataset.arcs;
  if (!arcs || layer.geometry_type !== 'polygon')
    throw new RangeError('Expected polygon boundaries');
  const sketchId = adapter.appendArc(arcs, line);
  const sketch: PathLayer = { geometry_type: 'polyline', shapes: [[[sketchId]]] };
  dataset.layers.push(sketch);
  adapter.addIntersectionCuts(dataset, { no_snap: true, rebuild_topology: true });
  dataset.layers.pop();
  const trace = sketch.shapes?.[0];
  if (!trace?.length) throw new RangeError('No sketch edges after intersection cuts');
  const ink = new Set(trace.flat().map((id) => unsignedArcId(id)));
  const existing = (layer.shapes ?? []).filter((shape): shape is PathShape => !!shape?.length);
  const donors = new Map<number, number | null>();
  for (const [row, shape] of (layer.shapes ?? []).entries()) {
    if (!shape) continue;
    for (const part of shape)
      for (const ref of part) {
        const arc = unsignedArcId(ref);
        const previous = donors.get(arc);
        donors.set(arc, previous === undefined || previous === row ? row : null);
      }
  }
  const boundary = new Set<number>();
  for (const shape of existing)
    for (const part of shape) for (const id of part) boundary.add(unsignedArcId(id));
  const tiles = adapter.buildPolygonMosaic(arcs, new Set([...boundary, ...ink]));
  return tiles
    .filter((tile) => {
      const edges = tile.flat().map((id) => unsignedArcId(id));
      if (
        !edges.some((id) => ink.has(id) && !boundary.has(id)) ||
        !edges.some((id) => boundary.has(id))
      )
        return false;
      const center = adapter.getShapeAnchor(tile, arcs);
      return (
        center !== null &&
        adapter.getShapeArea(tile, arcs) > 0 &&
        !existing.some((shape) => adapter.testPointInPolygon(center[0], center[1], shape, arcs))
      );
    })
    .map((shape) => {
      const owners = new Set<number | null>();
      for (const part of shape)
        for (const id of part) {
          const row = donors.get(unsignedArcId(id));
          if (row !== undefined) owners.add(row);
        }
      const donor = owners.values().next().value;
      return { shape, origin: owners.size === 1 && typeof donor === 'number' ? donor : undefined };
    });
}

export function checkBoundary(path: XY[], shape: PathShape, arcs: ArcCollection): void {
  const segments = path.slice(1).map((end, i): [Coordinate, Coordinate] => [path[i], end]);
  if (new SegmentConflictIndex([shapeSegments(shape, arcs)]).conflictsWithAny(segments))
    throw new RangeError('Sketch intersects an existing boundary');
}
