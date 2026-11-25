import type { TopologySource } from '../../domain/source/source';
import { getLayerId } from '../../domain/source/layer-utils';
import type { MapshaperLayer } from '../../shared/types/mapshaper-types';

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

export class LayerRegistry {
  constructor(private readonly _sources: globalThis.Map<string, TopologySource>) {}

  /**
   * Resolve `(sourceId, layerId)` to the underlying MapshaperLayer. When
   * `layerId` is omitted, resolve the source's first layer.
   *
   * `layerId` is matched in this priority order:
   *   1. The canonical id from `getLayerId(layer, idx)` — i.e. layer.name,
   *      then layer.id, then the positional `'layer-N'` fallback.
   *   2. `layer.name` (exact match).
   *   3. `layer.id` (exact match).
   *
   * Returns the FIRST hit; in a well-formed dataset every layer's
   * `getLayerId` is unique so the priority list is theoretical.
   */
  resolve(sourceId: string, layerId?: string | number): MapshaperLayer | null {
    const source = this._sources.get(sourceId);
    if (!source) return null;
    const layers = source.getLayers() as MapshaperLayer[];
    return layerId === undefined ? (layers[0] ?? null) : resolveLayerInList(layers, layerId);
  }
}
