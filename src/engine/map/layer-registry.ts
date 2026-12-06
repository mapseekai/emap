import type { TopologySource } from '../../domain/source/source';
import {
  AmbiguousLayerNameError,
  resolveLayerInList,
  type LayerSelector,
} from '../../domain/source/layer-utils';
import type { MapshaperLayer } from '../../shared/types/mapshaper-types';

export class LayerRegistry {
  constructor(private readonly _sources: globalThis.Map<string, TopologySource>) {}

  /**
   * Resolve a source layer. Omit the selector for the source's first layer.
   *
   * Accepts a native layer UUID, a zero-based index, or a unique display name.
   * A UUID-shaped string only matches an ID. Pass `{ name }` for an explicit
   * display-name lookup, including names that look like UUIDs.
   * Throws if the display name matches more than one layer.
   */
  resolve(sourceId: string, selector?: LayerSelector): MapshaperLayer | null {
    const source = this._sources.get(sourceId);
    if (!source) return null;
    const layers = source.getLayers() as MapshaperLayer[];
    return selector === undefined ? (layers[0] ?? null) : resolveLayerInList(layers, selector);
  }
}

/** Leaves a style unbound if a source change makes its display name ambiguous. */
export function resolveStyleLayer(
  registry: LayerRegistry,
  sourceId: string,
  selector?: LayerSelector,
): MapshaperLayer | null {
  try {
    return registry.resolve(sourceId, selector);
  } catch (error) {
    if (error instanceof AmbiguousLayerNameError) return null;
    throw error;
  }
}
