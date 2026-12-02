import { Bounds } from '../../domain/geo/bounds';
import { isWebMercatorCrs } from '../../domain/geo/crs-resolver';
import { webMercatorLatitude, webMercatorLongitude } from '../../domain/geo/web-mercator';
import type { MutableTopologySource } from '../../domain/source/source';
import { getDefaultMapshaperAdapter } from '../../integrations/mapshaper/adapter';
import type { MapshaperDataset } from '../../shared/types/mapshaper-types';

export { normalizeCrsString } from '../../integrations/mapshaper/adapter';

const EARTH_CIRCUMFERENCE_WEB_MERCATOR = 40075016.6855;

const INITIAL_EXTENT_PADDING = 1.07;

export interface ReprojectedSource {
  sourceId: string;
  source: MutableTopologySource;
  before: MapshaperDataset;
  beforeEditVersion: number;
  beforeAttributeVersion: number;
  after: MapshaperDataset;
}

export interface PreparedReprojection {
  replacements: ReprojectedSource[];
  extent: Bounds;
}

/**
 * Projection manages the coordinate reference system and provides
 * coordinate conversion between CRS-specific units and view-agnostic
 * representations.
 */
export class Projection {
  private _crs = 'EPSG:4326';

  get crs(): string {
    return this._crs;
  }

  setCRS(crs: string): void {
    this._crs = crs;
  }

  /**
   * Compute the map center in geographic coordinates.
   * For Web Mercator, converts projected coords to lat/lng.
   */
  getCenter(cx: number, cy: number): [number, number] {
    if (isWebMercatorCrs(this._crs)) {
      return [webMercatorLongitude(cx), webMercatorLatitude(cy)];
    }
    return [cx, cy];
  }

  /**
   * Compute a zoom level from the scale factor.
   * Only meaningful for Web Mercator — returns `0` for other CRS
   * (not a sentinel; prefer the {@link getScale} round-trip to detect CRS).
   */
  getZoom(mx: number): number {
    if (isWebMercatorCrs(this._crs)) {
      return Math.log2((mx * EARTH_CIRCUMFERENCE_WEB_MERCATOR) / 512);
    }
    return 0;
  }

  /**
   * Inverse of `getZoom`: the scale factor (|mx|) for a given zoom.
   * Only meaningful for Web Mercator — returns `NaN` otherwise so callers
   * can detect "zoom not applicable for this CRS" and fall back to scale.
   */
  getScale(zoom: number): number {
    if (isWebMercatorCrs(this._crs)) {
      return (Math.pow(2, zoom) * 512) / EARTH_CIRCUMFERENCE_WEB_MERCATOR;
    }
    return NaN;
  }

  /**
   * Reproject all sources to a target CRS.
   * Returns the merged extent of all reprojected layers.
   */
  async prepareReproject(
    targetCrs: string,
    sources: globalThis.Map<string, MutableTopologySource>,
    targetCrsMetadata?: string,
  ): Promise<PreparedReprojection> {
    const replacements: ReprojectedSource[] = [];
    for (const [sourceId, source] of sources) {
      const before = source.getDataset();
      if (!before) continue;
      const beforeEditVersion = before.editVersion ?? 0;
      const beforeAttributeVersion = before.attributeVersion ?? 0;
      const after = await source.prepareReproject(targetCrs, targetCrsMetadata);
      replacements.push({
        sourceId,
        source,
        before,
        beforeEditVersion,
        beforeAttributeVersion,
        after,
      });
    }

    const adapter = getDefaultMapshaperAdapter();
    const extent = new Bounds();
    for (const { after } of replacements) {
      for (const layer of after.layers) {
        if (!adapter.layerHasGeometry(layer)) continue;
        const bbox = adapter.getLayerBounds(layer, after.arcs);
        if (Number.isFinite(bbox.xmin)) {
          extent.merge(new Bounds(bbox.xmin, bbox.ymin, bbox.xmax, bbox.ymax));
        }
      }
    }
    if (extent.hasBounds()) extent.scale(INITIAL_EXTENT_PADDING);
    return { replacements, extent };
  }
}
