import type { PointLodPick } from '../../../engine/map/feature-query';
import type { VisibleLayerLookup } from '../../../engine/map/structured-keys';
import type { QueriedFeature, QueryFeaturesOptions } from '../../../engine/map/types';
import type { ArcCollection, MapshaperLayer } from '../../../shared/types/mapshaper-types';

/** Workspace cache service supplied by the `provider.cache` plugin. */
export interface CacheContract {
  /** Spatial operations consumed by the built-in query, source, and render services. */
  readonly _featureQuery: {
    /** A null mask leaves the layer unfiltered. */
    setFeatureMaskProvider(
      provider: ((sourceId: string, layerId: string) => Uint8Array | null) | null,
    ): void;
    setPointLodProvider(
      provider:
        | ((
            sourceId: string,
            layer: MapshaperLayer,
            bounds: readonly number[],
          ) => PointLodPick | null)
        | undefined,
    ): void;
    prebuildForRendering(sourceId: string): void;
    /** Return ordered IDs or null to scan directly. A drag limit allows unsorted IDs and null declines a patch. */
    getRenderCandidates(
      sourceId: string,
      layer: MapshaperLayer,
      bounds: readonly number[],
      dragLimit?: number,
    ): Uint32Array | null;
    query(
      geometryOrOptions?:
        | [number, number]
        | [[number, number], [number, number]]
        | QueryFeaturesOptions,
      options?: QueryFeaturesOptions,
      visibleLayers?: VisibleLayerLookup,
    ): QueriedFeature[];
    clear(sourceId?: string): void;
  };
  /** Arc IDs referenced by a layer, or null when it has no shapes. */
  _getLayerArcIds(sourceId: string, layer: MapshaperLayer, arcs: ArcCollection): Uint32Array | null;
  prebuildSpatialIndex(sourceId?: string): void;
  clearSpatialIndex(sourceId?: string): void;
  /** Clear spatial indexes without publishing a render cache event. */
  _clearSpatialIndexesForSources(sourceIds: Iterable<string>): void;
  /** Clear spatial indexes and layer arc IDs for these sources. */
  _invalidateShapeCachesForSources(sourceIds: Iterable<string>): void;
  /** Clear all spatial indexes and layer arc IDs, including for retired sources. */
  _invalidateAllShapeCaches(): void;
  dispose(): void;
}
