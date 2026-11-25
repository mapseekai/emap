import {
  getDefaultMapshaperAdapter,
  type MapshaperAdapter,
} from '../../../integrations/mapshaper/adapter';
import { PathGeometryPatchCommand } from '../../../domain/edit/commands/path-geometry-patch';
import { FeatureDeleteWithSelectionCommand } from '../../../domain/edit/commands/feature-delete';
import {
  isPathLayer,
  type MapshaperDataset,
  type MapshaperLayer,
  type PathLayer,
  type PathShape,
} from '../../../shared/types/mapshaper-types';
import { Err, OK, type OpResult } from '../../../shared/op-result';
import { resolveLayerInList } from '../layer-registry';
import type { AddPartOptions, DeletePartOptions, FeatureRef } from '../types';
import type { OpContext } from './_context';
import { runFirstPreparedEditCommand } from './_runner';
import {
  CONTACT_EPSILON,
  coordinateScale,
  coordinatesToArcSnapshot,
  type Coordinate,
  normalizeConsecutiveCoordinates,
  pathCoordinates,
  SegmentConflictIndex,
  shapeSegments,
  shoelaceArea,
  validatePolygon,
  validatePolygonArcReferences,
} from './geometry-2d';
import { collectPolygonExteriors } from './reshape-selected-polygon';
import { getLayerId } from '../../../domain/source/layer-utils';
import { SplitGeometryValidationError } from './split-selected-error';

type Part = Coordinate[];
type SelectedPath = {
  sourceId: string;
  layerId: string;
  layer: PathLayer;
  featureId: number;
  dataset: MapshaperDataset;
};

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

function isFailure(result: unknown): result is OpResult<void> {
  return typeof result === 'object' && result !== null && 'ok' in result && result.ok === false;
}

function lineSegments(part: readonly Coordinate[]): Array<[Coordinate, Coordinate]> {
  return part.slice(1).map((point, index) => [part[index]!, point]);
}

function normalizePart(value: unknown, polygon: boolean): Part | null {
  if (!Array.isArray(value) || !value.every(isCoordinate)) return null;
  const part = normalizeConsecutiveCoordinates(value);
  if (polygon) {
    const first = part[0];
    const last = part.at(-1);
    if (!first || !last) return null;
    if (first[0] !== last[0] || first[1] !== last[1]) part.push([first[0], first[1]]);
    return part.length >= 4 ? part : null;
  }
  return part.length >= 2 ? part : null;
}

function selectPath(ctx: OpContext, refs: FeatureRef[]): SelectedPath | OpResult<void> {
  if (refs.length !== 1) return Err.validation('selection', 'select exactly one feature');
  const { source: sourceId, layer: layerId, id: featureId } = refs[0]!;
  const source = ctx.host._sources.get(sourceId);
  if (!source) return Err.notFound('source', sourceId);
  const layer = ctx.host.layers.resolve(sourceId, layerId);
  if (!layer) return Err.notFound('layer', layerId);
  if (
    !isPathLayer(layer) ||
    (layer.geometry_type !== 'polygon' && layer.geometry_type !== 'polyline') ||
    !layer.shapes
  )
    return Err.validation('layer', 'selected layer must have polyline or polygon geometry');
  if (
    !Number.isInteger(featureId) ||
    featureId < 0 ||
    featureId >= layer.shapes.length ||
    !layer.shapes[featureId]
  )
    return Err.validation('selection', `selected feature ${featureId} has no geometry`);
  const dataset = source.getDataset();
  if (!dataset) return Err.notFound('source', sourceId);
  return { sourceId, layerId, layer, featureId, dataset };
}

function validatePolygonShape(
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

function pointInRing(point: Coordinate, ring: readonly Coordinate[]): boolean {
  let inside = false;
  for (let index = 1; index < ring.length; index++) {
    const [ax, ay] = ring[index - 1]!;
    const [bx, by] = ring[index]!;
    if (
      ay > point[1] !== by > point[1] &&
      point[0] < ((bx - ax) * (point[1] - ay)) / (by - ay) + ax
    )
      inside = !inside;
  }
  return inside;
}

function validateNewLine(
  part: Part,
  shape: PathShape,
  arcs: NonNullable<MapshaperDataset['arcs']>,
): string | null {
  const segments = lineSegments(part);
  if (new SegmentConflictIndex([segments], false).hasConflict()) return 'part self-intersects';
  if (new SegmentConflictIndex([shapeSegments(shape, arcs)]).conflictsWithAny(segments))
    return 'part conflicts with existing geometry';
  return null;
}

function validateNewPolygon(
  part: Part,
  shape: PathShape,
  arcs: NonNullable<MapshaperDataset['arcs']>,
  adapter: MapshaperAdapter,
): string | null {
  const segments = lineSegments(part);
  if (Math.abs(shoelaceArea(part)) === 0) return 'part must enclose an area';
  if (new SegmentConflictIndex([segments]).hasConflict()) return 'part self-intersects';
  const tolerance = coordinateScale(part) * CONTACT_EPSILON;
  const boundary = shapeSegments(shape, arcs);
  for (const point of part.slice(0, -1)) {
    if (adapter.testPointInPolygon(point[0], point[1], shape, arcs))
      return 'part overlaps an existing polygon';
    if (
      boundary.some(([start, end]) => {
        const dx = end[0] - start[0];
        const dy = end[1] - start[1];
        const t = Math.max(
          0,
          Math.min(
            1,
            ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / (dx * dx + dy * dy),
          ),
        );
        return (
          Math.hypot(point[0] - (start[0] + t * dx), point[1] - (start[1] + t * dy)) <= tolerance
        );
      })
    )
      return 'part vertices must not lie on a polygon boundary';
  }
  if (new SegmentConflictIndex([boundary]).conflictsWithAny(segments))
    return 'part intersects existing geometry';
  const exteriors = collectPolygonExteriors(shape, arcs, adapter);
  for (const exterior of exteriors) {
    if (
      pathCoordinates(shape[exterior.exteriorIndex]!, arcs)
        .slice(0, -1)
        .some((point) => pointInRing(point, part))
    )
      return 'part encloses an existing exterior';
  }
  const existing = exteriors[0];
  if (!existing) return 'selected polygon geometry is invalid';
  const existingCoordinates = pathCoordinates(shape[existing.exteriorIndex]!, arcs);
  if (shoelaceArea(part) * shoelaceArea(existingCoordinates) > 0)
    return 'part orientation must match existing exteriors';
  return null;
}

export async function addPart(ctx: OpContext, options: AddPartOptions): Promise<OpResult<void>> {
  const normalized = normalizePart(options.coordinates, false);
  if (!normalized)
    return Err.validation('part', 'part coordinates must contain at least two points');
  const refs = ctx.host._selection.getAll();
  const selected = selectPath(ctx, refs);
  if (isFailure(selected)) return selected;
  const polygon = selected.layer.geometry_type === 'polygon';
  const part = polygon ? normalizePart(normalized, true) : normalized;
  if (!part) return Err.validation('part', 'part coordinates must form a ring');
  if (!selected.dataset.arcs)
    return Err.validation('selection', 'selected path geometry is invalid');
  const adapter = getDefaultMapshaperAdapter();
  return ctx.runPreparedEditCommand(selected.sourceId, 'Add part', (planned, source) => {
    if (planned !== selected.dataset) return Err.staleOperation(selected.sourceId, 'Add part');
    const arcs = planned.arcs;
    const layer = resolveLayerInList(planned.layers, selected.layerId);
    if (
      !layer ||
      !isPathLayer(layer) ||
      layer.geometry_type !== selected.layer.geometry_type ||
      !layer.shapes ||
      !arcs
    )
      return Err.staleOperation(selected.sourceId, 'Add part');
    const shape = layer.shapes[selected.featureId] as PathShape | null;
    if (!shape) return Err.staleOperation(selected.sourceId, 'Add part');
    const shapeError = polygon ? validatePolygonShape(shape, arcs, adapter) : null;
    if (shapeError) return shapeError;
    const validation = polygon
      ? validateNewPolygon(part, shape, arcs, adapter)
      : validateNewLine(part, shape, arcs);
    if (validation) return Err.validation('part', validation);
    const stored = polygon ? [...part].reverse() : part;
    const afterShape = shape.concat([[arcs.size()]]);
    return {
      value: undefined,
      affectedSourceIds: [selected.sourceId],
      command: new PathGeometryPatchCommand({
        source,
        shapePatches: [{ layer, featureId: selected.featureId, before: shape, after: afterShape }],
        originalArcCount: arcs.size(),
        appendedArcs: [coordinatesToArcSnapshot(stored)],
        selection: ctx.host._selection,
        beforeSelection: ctx.host._selection.snapshot(),
        afterSelection: refs,
        publishSelection: (diff) => ctx.host._fireSelectionChange(diff),
        label: 'Add part',
      }),
    };
  });
}

function closestPartIndex(
  point: Coordinate,
  shape: PathShape,
  arcs: NonNullable<MapshaperDataset['arcs']>,
  adapter: MapshaperAdapter,
): { index: number; distance: number } | null {
  let closest: { index: number; distance: number } | null = null;
  for (let index = 0; index < shape.length; index++) {
    for (const [start, end] of shapeSegments([shape[index]!], arcs)) {
      const nearest = adapter.findClosestPointOnSeg(
        point[0],
        point[1],
        start[0],
        start[1],
        end[0],
        end[1],
        0,
      );
      const distance = Math.hypot(point[0] - nearest[0], point[1] - nearest[1]);
      if (!closest || distance < closest.distance) closest = { index, distance };
    }
  }
  return closest;
}

function polygonPartIndex(
  point: Coordinate,
  shape: PathShape,
  arcs: NonNullable<MapshaperDataset['arcs']>,
  adapter: MapshaperAdapter,
): number {
  let candidate = -1;
  let candidateArea = Infinity;
  for (let index = 0; index < shape.length; index++) {
    if (!adapter.testPointInPolygon(point[0], point[1], [shape[index]!], arcs)) continue;
    const area = Math.abs(
      shoelaceArea(shapeSegments([shape[index]!], arcs).map(([start]) => start)),
    );
    if (area < candidateArea) {
      candidate = index;
      candidateArea = area;
    }
  }
  return candidate;
}

function refMatchesLayer(
  ref: FeatureRef,
  sourceId: string,
  layer: MapshaperLayer,
  layerIndex: number,
): boolean {
  return (
    ref.source === sourceId &&
    (ref.layer === getLayerId(layer, layerIndex) ||
      ref.layer === layer.name ||
      ref.layer === layer.id)
  );
}

function selectionAfterFeatureRemoval(
  refs: FeatureRef[],
  sourceId: string,
  layer: MapshaperLayer,
  layerIndex: number,
  removedId: number | null,
): FeatureRef[] {
  if (removedId === null) return refs;
  return refs.flatMap((ref) => {
    if (!refMatchesLayer(ref, sourceId, layer, layerIndex)) return [ref];
    if (ref.id === removedId) return [];
    return [ref.id > removedId ? { ...ref, id: ref.id - 1 } : ref];
  });
}

export async function deletePart(
  ctx: OpContext,
  options: DeletePartOptions,
): Promise<OpResult<void>> {
  if (!isCoordinate(options.point)) return Err.validation('part', 'point coordinates are invalid');
  const adapter = getDefaultMapshaperAdapter();
  const tolerance = options.tolerance ?? 0;
  let searchedPolygon = false;
  const result = await runFirstPreparedEditCommand<{
    sourceId: string;
    layerKeys: readonly string[];
  } | null>(
    ctx,
    'Delete part',
    (sourceId, planned, source) => {
      const arcs = planned.arcs;
      if (!arcs) return null;
      for (let layerIndex = 0; layerIndex < planned.layers.length; layerIndex++) {
        const layer = planned.layers[layerIndex]!;
        if (
          !isPathLayer(layer) ||
          (layer.geometry_type !== 'polygon' && layer.geometry_type !== 'polyline') ||
          !layer.shapes
        )
          continue;
        const polygon = layer.geometry_type === 'polygon';
        if (polygon) searchedPolygon = true;
        for (let featureId = 0; featureId < layer.shapes.length; featureId++) {
          const shape = layer.shapes[featureId];
          if (!shape?.length) continue;
          const index = polygon
            ? polygonPartIndex(options.point, shape, arcs, adapter)
            : (() => {
                const closest = closestPartIndex(options.point, shape, arcs, adapter);
                return closest && closest.distance <= tolerance ? closest.index : -1;
              })();
          if (index === -1) continue;
          if (polygon) {
            const shapeError = validatePolygonShape(shape, arcs, adapter);
            if (shapeError) return null;
          }
          const beforeSelection = ctx.host._selection.snapshot();
          const currentRefs = ctx.host._selection.getAll();
          const exterior = polygon
            ? collectPolygonExteriors(shape, arcs, adapter).find(
                (group) => group.exteriorIndex === index,
              )
            : undefined;
          const removedIndexes = new Set([index, ...(exterior?.holeIndexes ?? [])]);
          const afterShape = shape.filter((_, partIndex) => !removedIndexes.has(partIndex));
          if (afterShape.length > 0) {
            return {
              value: null,
              affectedSourceIds: [sourceId],
              command: new PathGeometryPatchCommand({
                source,
                shapePatches: [{ layer, featureId, before: shape, after: afterShape }],
                originalArcCount: arcs.size(),
                appendedArcs: [],
                selection: ctx.host._selection,
                beforeSelection,
                afterSelection: currentRefs,
                publishSelection: (diff) => ctx.host._fireSelectionChange(diff),
                label: 'Delete part',
              }),
            };
          }
          const layerKeys = [
            getLayerId(layer, layerIndex),
            ...(layer.name ? [String(layer.name)] : []),
            ...(layer.id ? [String(layer.id)] : []),
          ];
          return {
            value: { sourceId, layerKeys },
            affectedSourceIds: [sourceId],
            command: new FeatureDeleteWithSelectionCommand({
              layer,
              featureId,
              shape,
              record: layer.data?.getRecords?.()[featureId] ?? null,
              source,
              selection: ctx.host._selection,
              beforeSelection,
              afterSelection: selectionAfterFeatureRemoval(
                currentRefs,
                sourceId,
                layer,
                layerIndex,
                featureId,
              ),
              publishSelection: (diff) => ctx.host._fireSelectionChange(diff),
              label: 'Delete part',
            }),
          };
        }
      }
      return null;
    },
    () =>
      Err.validation(
        'part',
        searchedPolygon ? 'no part contains the point' : 'no part near the point',
      ),
  );
  if (!result.ok) return result;
  if (result.value) {
    ctx.host._clearHighlightsForLayer?.(result.value.sourceId, result.value.layerKeys);
  }
  return OK;
}
