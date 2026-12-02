import type { Coord2, MapshaperLayer } from '../../shared/types/mapshaper-types';

export function getLayerId(layer: MapshaperLayer, index: number): string {
  if (layer?.name) return String(layer.name);
  if (layer?.id) return String(layer.id);
  return `layer-${index}`;
}

export function resolveLayerInList(
  layers: ReadonlyArray<MapshaperLayer>,
  layerId: string | number,
): MapshaperLayer | null {
  if (typeof layerId === 'number')
    return Number.isInteger(layerId) && layerId >= 0 ? (layers[layerId] ?? null) : null;
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i];
    if (!layer) continue;
    if (getLayerId(layer, i) === layerId) return layer;
  }
  for (const layer of layers) {
    if (layer?.name === layerId) return layer;
  }
  for (const layer of layers) {
    if (layer?.id === layerId) return layer;
  }
  return null;
}

export function normalizePointShape(shape: unknown): Coord2[] {
  if (!shape) return [];
  if (!Array.isArray(shape)) return [];
  if (typeof shape[0] === 'number') {
    return [shape as Coord2];
  }
  if (Array.isArray(shape[0])) {
    return shape as Coord2[];
  }
  return [];
}
