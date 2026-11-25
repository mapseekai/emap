import {
  getDefaultMapshaperAdapter,
  type MapshaperAdapter,
} from '../../../integrations/mapshaper/adapter';
import type { MapshaperDataset, PathShape } from '../../../shared/types/mapshaper-types';
import { isPathLayer, type PathLayer } from '../../../shared/types/mapshaper-types';
import { PathGeometryPatchCommand } from '../../../domain/edit/commands/path-geometry-patch';
import { FeatureAppendCommand } from '../../../domain/edit/commands/feature-append';
import { Err, type OpResult } from '../../../shared/op-result';
import type { AddRingOptions, DeleteRingOptions, FillRingOptions } from '../types';
import type { OpContext } from './_context';
import { runFirstPreparedEditCommand } from './_runner';
import {
  type Coordinate,
  CONTACT_EPSILON,
  coordinateScale,
  coordinatesToArcSnapshot,
  normalizeConsecutiveCoordinates,
  SegmentConflictIndex,
  shapeSegments,
  shoelaceArea,
  validatePolygon,
  validatePolygonArcReferences,
} from './geometry-2d';
import { collectPolygonExteriors } from './reshape-selected-polygon';
import { SplitGeometryValidationError } from './split-selected-error';

type Ring = Coordinate[];

function isCoordinate(value: unknown): value is [number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'number' &&
    Number.isFinite(value[0]) &&
    typeof value[1] === 'number' &&
    Number.isFinite(value[1])
  );
}

function normalizeRing(value: unknown): Ring | null {
  if (!Array.isArray(value) || !value.every(isCoordinate)) return null;
  const ring = normalizeConsecutiveCoordinates(value);
  if (ring.length === 0) return null;
  const first = ring[0]!;
  const last = ring.at(-1)!;
  if (first[0] !== last[0] || first[1] !== last[1]) ring.push([first[0], first[1]]);
  return ring.length >= 4 ? ring : null;
}

function ringSegments(ring: readonly Coordinate[]): Array<[Coordinate, Coordinate]> {
  return ring.slice(1).map((point, index) => [ring[index]!, point]);
}

function distanceToSegment(point: Coordinate, start: Coordinate, end: Coordinate): number {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const lengthSquared = dx * dx + dy * dy;
  const t =
    lengthSquared === 0
      ? 0
      : Math.max(
          0,
          Math.min(1, ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / lengthSquared),
        );
  return Math.hypot(point[0] - (start[0] + t * dx), point[1] - (start[1] + t * dy));
}

function validateTargetShape(
  shape: PathShape,
  arcs: NonNullable<MapshaperDataset['arcs']>,
  adapter: MapshaperAdapter,
): OpResult<void> | null {
  try {
    validatePolygonArcReferences(shape, arcs);
    validatePolygon(shape, arcs, adapter);
    return null;
  } catch (error) {
    if (error instanceof SplitGeometryValidationError)
      return Err.validation('geometry', error.reason);
    throw error;
  }
}

function ringTarget(
  ring: Ring,
  shape: PathShape,
  arcs: NonNullable<MapshaperDataset['arcs']>,
  adapter: MapshaperAdapter,
): { exteriorIndex: number; insertIndex: number } | 'outside' | string {
  const boundary = shapeSegments(shape, arcs);
  const tolerance = coordinateScale(ring) * CONTACT_EPSILON;
  for (const point of ring.slice(0, -1)) {
    if (!adapter.testPointInPolygon(point[0], point[1], shape, arcs)) return 'outside';
    if (boundary.some(([start, end]) => distanceToSegment(point, start, end) <= tolerance))
      return 'ring vertices must not lie on a polygon boundary';
  }
  if (new SegmentConflictIndex([boundary]).conflictsWithAny(ringSegments(ring)))
    return 'ring intersects a polygon boundary';
  const exterior = collectPolygonExteriors(shape, arcs, adapter).find(({ exteriorIndex }) =>
    ring
      .slice(0, -1)
      .every((point) =>
        adapter.testPointInPolygon(point[0], point[1], [shape[exteriorIndex]!], arcs),
      ),
  );
  if (!exterior) return 'outside';
  return {
    exteriorIndex: exterior.exteriorIndex,
    insertIndex: Math.max(exterior.exteriorIndex, exterior.holeIndexes.at(-1) ?? -1) + 1,
  };
}

export async function addRing(ctx: OpContext, options: AddRingOptions): Promise<OpResult<void>> {
  const ring = normalizeRing(options.ring);
  if (!ring) return Err.validation('ring', 'ring coordinates are invalid');
  if (Math.abs(shoelaceArea(ring)) === 0)
    return Err.validation('ring', 'ring must enclose an area');
  if (new SegmentConflictIndex([ringSegments(ring)]).hasConflict())
    return Err.validation('ring', 'ring self-intersects');
  const adapter = getDefaultMapshaperAdapter();
  return runFirstPreparedEditCommand(
    ctx,
    'Add ring',
    (sourceId, dataset, source) => {
      const arcs = dataset.arcs;
      if (!arcs) return null;
      let reason: string | null = null;
      for (const layer of dataset.layers) {
        if (!isPathLayer(layer) || layer.geometry_type !== 'polygon' || !layer.shapes) continue;
        for (let featureId = 0; featureId < layer.shapes.length; featureId++) {
          const shape = layer.shapes[featureId];
          if (!shape?.length) continue;
          if (
            !shape.some((part) =>
              adapter.testPointInPolygon(ring[0]![0], ring[0]![1], [part], arcs),
            )
          )
            continue;
          const target = ringTarget(ring, shape, arcs, adapter);
          if (target === 'outside') continue;
          if (typeof target === 'string') {
            reason = reason ?? target;
            continue;
          }
          const shapeError = validateTargetShape(shape, arcs, adapter);
          if (shapeError) return shapeError;
          const exteriorCoordinates = shapeSegments([shape[target.exteriorIndex]!], arcs).map(
            ([start]) => start,
          );
          const hole =
            shoelaceArea(ring) * shoelaceArea(exteriorCoordinates) > 0 ? [...ring].reverse() : ring;
          const afterShape = shape.slice();
          afterShape.splice(target.insertIndex, 0, [arcs.size()]);
          return {
            value: undefined,
            affectedSourceIds: [sourceId],
            command: new PathGeometryPatchCommand({
              source,
              shapePatches: [{ layer, featureId, before: shape, after: afterShape }],
              originalArcCount: arcs.size(),
              appendedArcs: [coordinatesToArcSnapshot(hole)],
              selection: ctx.host._selection,
              beforeSelection: ctx.host._selection.snapshot(),
              afterSelection: ctx.host._selection.getAll(),
              publishSelection: (diff) => ctx.host._fireSelectionChange(diff),
              label: 'Add ring',
            }),
          };
        }
      }
      return reason === null ? null : Err.validation('ring', reason);
    },
    () => Err.validation('ring', 'ring is not inside a polygon exterior'),
  );
}

interface LocatedHole {
  layer: PathLayer;
  shape: PathShape;
  featureId: number;
  ringIndex: number;
}

function locateHoleAtPoint(
  [px, py]: Coordinate,
  dataset: MapshaperDataset,
  arcs: NonNullable<MapshaperDataset['arcs']>,
  adapter: MapshaperAdapter,
): LocatedHole | null {
  for (const layer of dataset.layers) {
    if (layer.geometry_type !== 'polygon' || !isPathLayer(layer) || !layer.shapes) continue;
    for (let featureId = 0; featureId < layer.shapes.length; featureId++) {
      const shape = layer.shapes[featureId];
      if (!shape?.some((part) => adapter.testPointInPolygon(px, py, [part], arcs))) continue;
      for (const { exteriorIndex, holeIndexes } of collectPolygonExteriors(shape, arcs, adapter)) {
        if (!adapter.testPointInPolygon(px, py, [shape[exteriorIndex]!], arcs)) continue;
        const ringIndex = holeIndexes.find((index) =>
          adapter.testPointInPolygon(px, py, [shape[index]!], arcs),
        );
        if (ringIndex !== undefined) return { layer, shape, featureId, ringIndex };
      }
    }
  }
  return null;
}

async function editHole(
  ctx: OpContext,
  point: Coordinate,
  label: 'Delete ring' | 'Fill ring',
): Promise<OpResult<void>> {
  if (!isCoordinate(point)) return Err.validation('ring', 'point coordinates are invalid');
  const adapter = getDefaultMapshaperAdapter();
  return runFirstPreparedEditCommand(
    ctx,
    label,
    (sourceId, dataset, source) => {
      const arcs = dataset.arcs;
      if (!arcs) return null;
      const hole = locateHoleAtPoint(point, dataset, arcs, adapter);
      if (!hole || validateTargetShape(hole.shape, arcs, adapter)) return null;
      const { layer, featureId, shape, ringIndex } = hole;
      const command =
        label === 'Delete ring'
          ? new PathGeometryPatchCommand({
              source,
              shapePatches: [
                {
                  layer,
                  featureId,
                  before: shape,
                  after: shape.filter((_, index) => index !== ringIndex),
                },
              ],
              originalArcCount: arcs.size(),
              appendedArcs: [],
              selection: ctx.host._selection,
              beforeSelection: ctx.host._selection.snapshot(),
              afterSelection: ctx.host._selection.getAll(),
              publishSelection: (diff) => ctx.host._fireSelectionChange(diff),
              label,
            })
          : new FeatureAppendCommand({
              layer,
              source,
              appendedShape: [
                shape[ringIndex]!.slice()
                  .reverse()
                  .map((arcId) => ~arcId),
              ],
              appendedRecord: layer.data?.getRecords?.() ? {} : null,
              label,
            });
      return { value: undefined, affectedSourceIds: [sourceId], command };
    },
    () => Err.validation('ring', 'no ring contains the point'),
  );
}

export function deleteRing(ctx: OpContext, options: DeleteRingOptions): Promise<OpResult<void>> {
  return editHole(ctx, options.point, 'Delete ring');
}

export function fillRing(ctx: OpContext, options: FillRingOptions): Promise<OpResult<void>> {
  return editHole(ctx, options.point, 'Fill ring');
}
