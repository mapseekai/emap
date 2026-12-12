import type { EditHandlerHost } from './edit-handler-host';
import type { FeatureRef } from '../../map/types';
import type { ArcCollection, PathLayer, PathShape } from '../../../shared/types/mapshaper-types';
import { isPathLayer } from '../../../shared/types/mapshaper-types';
import { LayerRegistry } from '../../map/layer-registry';
import type { SketchSnapTarget } from './sketch-session';
import { findPathVertexSnapTarget } from './path-snap';

export interface SnapSelectionContext {
  key: string;
  ref: FeatureRef;
  layer: PathLayer;
  arcs: ArcCollection | null;
}

export function isPathShape(shape: unknown): shape is PathShape {
  return (
    Array.isArray(shape) &&
    shape.length > 0 &&
    shape.every((part) => Array.isArray(part) && part.length > 0)
  );
}

export function resolvePathSelectionContext(
  map: EditHandlerHost,
  geometryTypes: readonly ('polygon' | 'polyline')[],
): SnapSelectionContext | null {
  const selected = map.getSelection();
  if (!Array.isArray(selected) || selected.length !== 1 || !(0 in selected)) return null;
  const ref = selected[0];
  if (
    !ref ||
    typeof ref.source !== 'string' ||
    typeof ref.layer !== 'string' ||
    !Number.isInteger(ref.id) ||
    ref.id < 0
  )
    return null;
  const layer = LayerRegistry.resolveMutable(map.layers, ref.source, ref.layer);
  if (
    !layer ||
    !isPathLayer(layer) ||
    !geometryTypes.includes(layer.geometry_type as 'polygon' | 'polyline') ||
    !layer.shapes ||
    !isPathShape(layer.shapes[ref.id])
  )
    return null;
  const arcs = map.getSource(ref.source)?.getArcs();
  return { key: JSON.stringify([ref.source, ref.layer, ref.id]), ref, layer, arcs: arcs ?? null };
}

export function findVertexSnapTarget(
  map: EditHandlerHost,
  px: number,
  py: number,
  threshold: number,
  context: SnapSelectionContext,
): SketchSnapTarget | null {
  const vertexData = context.arcs?.getVertexData?.();
  const shape = context.layer.shapes?.[context.ref.id];
  if (!vertexData || !shape) return null;
  const arcIds: number[] = [];
  for (const part of shape) {
    for (const rawArcId of part) arcIds.push(rawArcId < 0 ? -rawArcId - 1 : rawArcId);
  }
  return findPathVertexSnapTarget(map, px, py, threshold, { vertexData, arcIds });
}
