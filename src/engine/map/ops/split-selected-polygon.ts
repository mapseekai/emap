import type { PathEditOperations } from '../../../domain/edit/path-operations';
import type { MapshaperDataset, PathLayer, PathShape } from '../../../shared/types/mapshaper-types';
import type { SplitCutter } from '../../../domain/edit/advanced';
import {
  arcEndpoints,
  type Coordinate,
  normalizeConsecutiveCoordinates,
  segmentIntersection,
  shapeSegments,
  unsignedArcId,
  validatePolygon,
  validatePolygonArcReferences,
} from './geometry-2d';
import { SplitGeometryValidationError } from './split-selected-error';
import type { SplitPieces } from './split-selected-line';

const EPSILON = Number.EPSILON * 1024;

function properCrossings(
  shape: PathShape,
  cutter: readonly Coordinate[],
  arcs: NonNullable<MapshaperDataset['arcs']>,
  adapter: PathEditOperations,
): Set<string> {
  const lengths = cutter
    .slice(1)
    .map((point, index) => Math.hypot(point[0] - cutter[index]![0], point[1] - cutter[index]![1]));
  const offsets = [0];
  for (const [index, length] of lengths.entries()) {
    const distance = offsets[index] + length;
    if (!Number.isFinite(distance))
      throw new SplitGeometryValidationError('cutter', 'line cutter length must be finite');
    offsets.push(distance);
  }
  const events: Array<{ point: Coordinate; distance: number }> = [];
  for (let index = 1; index < cutter.length; index++) {
    const start = cutter[index - 1]!,
      end = cutter[index]!,
      length = lengths[index - 1]!;
    if (length === 0) continue;
    for (const [boundaryStart, boundaryEnd] of shapeSegments(shape, arcs)) {
      const point = segmentIntersection(start, end, boundaryStart, boundaryEnd);
      if (point)
        events.push({
          point,
          distance: offsets[index - 1]! + Math.hypot(point[0] - start[0], point[1] - start[1]),
        });
    }
  }
  const groups: Array<{
    distance: number;
    events: Array<{ point: Coordinate; distance: number }>;
  }> = [];
  for (const event of events.sort((left, right) => left.distance - right.distance)) {
    const group = groups.at(-1);
    if (group?.distance === event.distance) group.events.push(event);
    else groups.push({ distance: event.distance, events: [event] });
  }
  const totalLength = offsets[offsets.length - 1];
  const firstPoint = cutter[0];
  const lastPoint = cutter[cutter.length - 1];
  const pointAt = (distance: number): Coordinate => {
    for (let index = 0; index < lengths.length; index += 1) {
      if (distance > offsets[index + 1]) continue;
      const start = cutter[index];
      const end = cutter[index + 1];
      const length = lengths[index];
      const fraction = length === 0 ? 0 : (distance - offsets[index]) / length;
      return [start[0] + fraction * (end[0] - start[0]), start[1] + fraction * (end[1] - start[1])];
    }
    return lastPoint;
  };
  const midpoint = (from: number, to: number, wraps: boolean): number => {
    if (!wraps) return from + (to - from) / 2;
    const toSeam = totalLength - from;
    const half = toSeam / 2 + to / 2;
    return half <= toSeam ? from + half : half - toSeam;
  };

  const closed = firstPoint[0] === lastPoint[0] && firstPoint[1] === lastPoint[1];
  const distanceError = EPSILON * Math.max(totalLength, 1);
  const firstGroup = groups[0];
  const lastGroup = groups.at(-1);
  if (
    closed &&
    firstGroup &&
    lastGroup &&
    firstGroup !== lastGroup &&
    Math.abs(firstGroup.distance) <= distanceError &&
    Math.abs(lastGroup.distance - totalLength) <= distanceError &&
    firstGroup.events.some(
      (event) => event.point[0] === firstPoint[0] && event.point[1] === firstPoint[1],
    ) &&
    lastGroup.events.some(
      (event) => event.point[0] === lastPoint[0] && event.point[1] === lastPoint[1],
    )
  ) {
    for (const event of lastGroup.events) firstGroup.events.push(event);
    groups.pop();
  }

  const crossings = new Set<string>();
  if (groups.length < 2) return crossings;
  for (const [index, group] of groups.entries()) {
    if (!closed && (group.distance === 0 || group.distance === totalLength)) continue;
    const wrapsBefore = closed && index === 0;
    const wrapsAfter = closed && index === groups.length - 1;
    const previous = wrapsBefore ? groups[groups.length - 1] : groups[index - 1];
    const next = wrapsAfter ? groups[0] : groups[index + 1];
    const before = pointAt(midpoint(previous?.distance ?? 0, group.distance, wrapsBefore));
    const after = pointAt(midpoint(group.distance, next?.distance ?? totalLength, wrapsAfter));
    if (
      adapter.testPointInPolygon(before[0], before[1], shape, arcs) !==
      adapter.testPointInPolygon(after[0], after[1], shape, arcs)
    ) {
      for (const event of group.events) crossings.add(`${event.point[0]},${event.point[1]}`);
    }
  }
  return crossings;
}

function endpointKeys(shape: PathShape, arcs: NonNullable<MapshaperDataset['arcs']>): Set<string> {
  const keys = new Set<string>();
  for (const part of shape)
    for (const id of part) {
      const [start, end] = arcEndpoints(arcs, id);
      keys.add(`${start[0]},${start[1]}`);
      keys.add(`${end[0]},${end[1]}`);
    }
  return keys;
}

export function splitSelectedPolygons(
  dataset: MapshaperDataset,
  layerIndex: number,
  selectedIds: ReadonlySet<number>,
  cutter: Extract<SplitCutter, { type: 'polyline' }>,
  adapter: PathEditOperations,
): SplitPieces[] {
  const arcs = dataset.arcs;
  const layer = dataset.layers[layerIndex];
  if (!arcs || !layer?.shapes || layer.geometry_type !== 'polygon')
    throw new SplitGeometryValidationError('geometry', 'Selected layer has no path geometry');
  const cutterCoordinates = normalizeConsecutiveCoordinates(cutter.coordinates);
  if (cutterCoordinates.length < 2)
    throw new SplitGeometryValidationError('cutter', 'Line cutter needs at least two coordinates');

  const crossingIds = new Set<number>();
  for (const featureId of selectedIds) {
    const shape = layer.shapes[featureId] as PathShape | null;
    if (!shape) continue;
    validatePolygonArcReferences(shape, arcs);
    validatePolygon(shape, arcs, adapter);
    if (properCrossings(shape, cutterCoordinates, arcs, adapter).size >= 2)
      crossingIds.add(featureId);
  }
  if (!crossingIds.size) return [];

  const cutterArcId = arcs.size();
  adapter.appendEmptyArc(arcs);
  for (const point of cutterCoordinates) adapter.appendVertex(arcs, [point[0], point[1]]);
  const cutterLayer: PathLayer = { geometry_type: 'polyline', shapes: [[[cutterArcId]]] };
  dataset.layers.push(cutterLayer);
  adapter.addIntersectionCuts(dataset, { no_snap: true, rebuild_topology: true });

  const cutterShape = cutterLayer.shapes?.[0];
  if (!cutterShape?.length)
    throw new SplitGeometryValidationError(
      'cutter',
      'line cutter has no geometry after intersection cuts',
    );
  const cutterIds = new Set(cutterShape.flat().map(unsignedArcId));
  const cutterNodes = endpointKeys(cutterShape, arcs);
  const results: SplitPieces[] = [];
  for (const featureId of crossingIds) {
    const original = layer.shapes![featureId] as PathShape | null;
    if (!original) continue;
    const boundaryIds = new Set(original.flat().map(unsignedArcId));
    const boundaryNodes = endpointKeys(original, arcs);
    const sharedNodes = [...boundaryNodes].filter((node) => cutterNodes.has(node));
    if (sharedNodes.length < 2) continue;
    const originalArea = adapter.getShapeArea(original, arcs);
    const tiles = adapter
      .buildPolygonMosaic(arcs, new Set([...boundaryIds, ...cutterIds]))
      .filter((tile) => {
        const anchor = adapter.getShapeAnchor(tile, arcs);
        return anchor !== null && adapter.testPointInPolygon(anchor[0], anchor[1], original, arcs);
      })
      .filter((tile) => adapter.getShapeArea(tile, arcs) > 0);
    if (tiles.length < 2) continue;
    const coveredArea = tiles.reduce((sum, tile) => sum + adapter.getShapeArea(tile, arcs), 0);
    const tolerance = Math.max(originalArea * 1e-10, Number.EPSILON * 1024);
    if (Math.abs(coveredArea - originalArea) > tolerance)
      throw new SplitGeometryValidationError(
        'geometry',
        'polygon split failed coverage validation',
      );
    results.push({ featureId, pieces: tiles });
  }
  return results;
}
