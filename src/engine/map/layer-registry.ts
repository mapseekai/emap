import type { TopologySource } from '../../domain/source/source';
import { resolveLayerInList } from '../../domain/source/layer-utils';
import type { MapshaperLayer } from '../../shared/types/mapshaper-types';

export class LayerRegistry {
  constructor(private readonly _sources: globalThis.Map<string, TopologySource>) {}

  /**
   * Resolve `(sourceId, layerId)` to the underlying MapshaperLayer. When
   * `layerId` is omitted, resolve the source's first layer.
   *
   * Accepts a native layer UUID, a zero-based index, or a unique display name.
   * Throws if the display name matches more than one layer.
   */
  resolve(sourceId: string, layerId?: string | number): MapshaperLayer | null {
    const source = this._sources.get(sourceId);
    if (!source) return null;
    const layers = source.getLayers() as MapshaperLayer[];
    return layerId === undefined ? (layers[0] ?? null) : resolveLayerInList(layers, layerId);
  }
}
