import type { Coord2, MapshaperLayer } from '../../shared/types/mapshaper-types';

export function getLayerId(layer: MapshaperLayer, index: number): string {
  if (layer?.name) return String(layer.name);
  if (layer?.id) return String(layer.id);
  return `layer-${index}`;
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
