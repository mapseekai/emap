import type { Coord2, MapshaperLayer } from '../../shared/types/mapshaper-types';

const LAYER_ID_PATTERN = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

declare const layerUuid: unique symbol;
type LayerUuid = string & { readonly [layerUuid]: true };

export function isLayerUuid(id: unknown): id is LayerUuid {
  return typeof id === 'string' && LAYER_ID_PATTERN.test(id);
}

function createLayerId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function ensureLayerIds(layers: readonly MapshaperLayer[]): void {
  const used = new Set<string>();
  const missing: MapshaperLayer[] = [];
  for (const layer of layers) {
    if (isLayerUuid(layer.id)) {
      const id = layer.id.toLowerCase();
      if (!used.has(id)) {
        if (layer.id !== id) layer.id = id;
        used.add(id);
        continue;
      }
    }
    missing.push(layer);
  }
  for (const layer of missing) {
    let id = createLayerId();
    while (used.has(id)) id = createLayerId();
    layer.id = id;
    used.add(id);
  }
}

export function getLayerId(layer: MapshaperLayer, index: number): string {
  if (isLayerUuid(layer?.id)) return layer.id;
  if (layer?.name) return String(layer.name);
  if (layer?.id) return String(layer.id);
  return `layer-${index}`;
}

export class AmbiguousLayerNameError extends Error {
  constructor(name: string) {
    super(`Layer name "${name}" is ambiguous. Use its layer ID.`);
    this.name = 'AmbiguousLayerNameError';
  }
}

/** A UUID or legacy selector, an index, or an explicit display name. */
export type LayerSelector = string | number | { readonly name: string };

export function findLayerInList<Layer extends { name?: string; id?: string }>(
  layers: readonly Layer[],
  selector: LayerSelector,
): Layer | 'ambiguous' | null {
  if (typeof selector === 'number')
    return Number.isInteger(selector) && selector >= 0 ? (layers[selector] ?? null) : null;

  if (isLayerUuid(selector)) {
    const id = selector.toLowerCase();
    for (const layer of layers) {
      if (layer && (layer.id === id || layer.id === selector)) return layer;
    }
    return null;
  }

  const explicitName = typeof selector !== 'string';
  const name = explicitName ? selector?.name : selector;
  if (typeof name !== 'string') return null;
  let named: Layer | null = null;
  let fallback: Layer | null = null;
  for (const [index, layer] of layers.entries()) {
    if (!layer) continue;
    if (layer.name === name) {
      if (named) return 'ambiguous';
      named = layer;
    }
    if (
      !explicitName &&
      (layer.id === name || (!layer.name && !layer.id && `layer-${index}` === name))
    ) {
      fallback ??= layer;
    }
  }
  return named ?? fallback;
}

export function resolveLayerInList<Layer extends { name?: string; id?: string }>(
  layers: readonly Layer[],
  selector: LayerSelector,
): Layer | null {
  const layer = findLayerInList(layers, selector);
  if (layer === 'ambiguous') {
    throw new AmbiguousLayerNameError(
      typeof selector === 'object' ? selector.name : String(selector),
    );
  }
  return layer;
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
