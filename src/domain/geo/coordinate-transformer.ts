import type { ResolvedProjectCrs } from './crs-resolver';

/** Transform between a CRS and geographic coordinates. */
export interface GeographicCoordinateTransformer {
  readonly isGeographic: boolean;
  readonly isEarthCompatible: boolean;
  readonly semiMajorAxis: number;
  readonly flattening: number;
  inverse(point: readonly [number, number]): [number, number] | null;
  forward(lngLat: readonly [number, number]): [number, number] | null;
}

/** Resolve and create the transformer used by a coordinate calculator. */
export interface CoordinateCalculatorOperations {
  resolveProjectCrsDefinition(crs: string): Promise<ResolvedProjectCrs>;
  createTransformer(definition: string): GeographicCoordinateTransformer;
}
