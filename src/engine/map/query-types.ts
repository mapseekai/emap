export interface QueryFeaturesOptions {
  layers?: string[];
}

export interface QueriedFeature {
  id: number;
  source: string;
  layer: string;
  geometryType: string;
  properties: Record<string, unknown>;
}

export interface FeatureRef {
  id: number;
  source: string;
  layer: string;
}

export interface HighlightStyle {
  color?: string;
  width?: number;
  radius?: number;
  fill?: boolean;
  /**
   * Fill opacity applied to highlighted polygon interiors, multiplied with
   * `color`'s own alpha (MapLibre `fill-opacity` semantics). Unset or `0`
   * keeps polygon highlights outline-only; `fill` remains point-only.
   */
  fillOpacity?: number;
}
