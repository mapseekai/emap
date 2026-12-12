import {
  AmbiguousLayerNameError,
  resolveLayerInList,
  type LayerSelector,
} from '../../domain/source/layer-utils';
import type { MapshaperLayer, ReadonlyMapshaperLayer } from '../../shared/types/mapshaper-types';

export class LayerRegistry {
  constructor(
    private readonly _sources: ReadonlyMap<string, { getLayers(): readonly MapshaperLayer[] }>,
  ) {}

  /**
   * Resolve a read-only view of a live source layer. Omit the selector for the source's first layer.
   *
   * Accepts a native layer UUID, a zero-based index, or a unique display name.
   * A UUID-shaped string only matches an ID. Pass `{ name }` for an explicit
   * display-name lookup, including names that look like UUIDs.
   * Throws if the display name matches more than one layer.
   */
  resolve(sourceId: string, selector: LayerSelector = 0): ReadonlyMapshaperLayer | null {
    const source = this._sources.get(sourceId);
    return source ? resolveLayerInList(source.getLayers(), selector) : null;
  }

  /** @internal */
  static resolveMutable(
    registry: LayerRegistry,
    sourceId: string,
    selector?: LayerSelector,
  ): MapshaperLayer | null {
    // The registry's constructor requires sources that return mutable live layers.
    return registry.resolve(sourceId, selector) as MapshaperLayer | null;
  }
}

/** Leaves a style unbound if a source change makes its display name ambiguous. */
export function resolveStyleLayer(
  registry: LayerRegistry,
  sourceId: string,
  selector?: LayerSelector,
): MapshaperLayer | null {
  try {
    return LayerRegistry.resolveMutable(registry, sourceId, selector);
  } catch (error) {
    if (error instanceof AmbiguousLayerNameError) return null;
    throw error;
  }
}
