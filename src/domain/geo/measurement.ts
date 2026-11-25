import { createWgs84CoordinateTransformer } from '../../integrations/mapshaper/adapter';
import type { GeographicCoordinateTransformer } from '../../integrations/mapshaper/adapter';
import { Geodesic } from 'geographiclib-geodesic';
import { geodesicDistanceMeters, type GeodesicInstance } from './geodesic';
import { resolveProjectCrsDefinition } from './crs-resolver';

const DEGREES_TO_RADIANS = Math.PI / 180;
const WGS84_SEMI_MAJOR_AXIS = 6_378_137;
const WGS84_FLATTENING = 1 / 298.257_223_563;
const WGS84_GEODESIC = new Geodesic.Geodesic(WGS84_SEMI_MAJOR_AXIS, WGS84_FLATTENING);

export type MeasurementMode = 'length' | 'area';
export type MeasurementPoint = readonly [number, number];

export interface MeasurementContext {
  inverse(point: MeasurementPoint): [number, number] | null;
  forward(lngLat: MeasurementPoint): [number, number] | null;
  length(points: readonly MeasurementPoint[]): number | null;
  area(points: readonly MeasurementPoint[]): number | null;
}

export class MeasurementCalculator {
  private _projection?: { signature: string; context: MeasurementContext | null };

  async getContext(crs: string): Promise<MeasurementContext | null> {
    try {
      const { definition, signature } = await resolveProjectCrsDefinition(crs);
      if (this._projection?.signature === signature) return this._projection.context;
      const context = this._createContext(definition);
      this._projection = { signature, context };
      return context;
    } catch {
      return null;
    }
  }

  private _createContext(definition: string): MeasurementContext | null {
    const transformer = createWgs84CoordinateTransformer(definition);
    if (!transformer.isEarthCompatible) return null;

    const geodesic = WGS84_GEODESIC;
    return {
      inverse(point): [number, number] | null {
        return transformer.inverse(point);
      },
      forward(lngLat): [number, number] | null {
        return transformer.forward(lngLat);
      },
      length(points): number | null {
        const lngLat = toGeographicPoints(points, transformer);
        return lngLat ? calculateGeodesicLength(lngLat, geodesic) : null;
      },
      area(points): number | null {
        const lngLat = toGeographicPoints(points, transformer);
        return lngLat ? calculateSphericalArea(lngLat) : null;
      },
    };
  }
}

export function calculateSphericalArea(points: readonly MeasurementPoint[]): number | null {
  const ring = normalizeRing(points);
  if (!ring) return null;

  let sum = 0;
  let previousLongitude = ring[0][0];
  let previousLatitude = ring[0][1] * DEGREES_TO_RADIANS;
  for (let index = 1; index <= ring.length; index++) {
    const point = ring[index % ring.length];
    let longitude = point[0];
    while (longitude - previousLongitude > 180) longitude -= 360;
    while (longitude - previousLongitude < -180) longitude += 360;

    const latitude = point[1] * DEGREES_TO_RADIANS;
    sum +=
      (longitude - previousLongitude) *
      DEGREES_TO_RADIANS *
      (2 + Math.sin(previousLatitude) + Math.sin(latitude));
    previousLongitude = longitude;
    previousLatitude = latitude;
  }

  const rawArea = Math.abs((sum * WGS84_SEMI_MAJOR_AXIS * WGS84_SEMI_MAJOR_AXIS) / 2);
  const surfaceArea = 4 * Math.PI * WGS84_SEMI_MAJOR_AXIS * WGS84_SEMI_MAJOR_AXIS;
  const boundedArea = rawArea % surfaceArea;
  const area = Math.min(boundedArea, surfaceArea - boundedArea);
  return Number.isFinite(area) ? area : null;
}

export function formatMeasurement(mode: MeasurementMode, value: number | null): string | null {
  if (value === null || !Number.isFinite(value) || value < 0) return null;

  if (mode === 'length') {
    return value < 1_000 ? `${value.toFixed(2)} m` : `${(value / 1_000).toFixed(2)} km`;
  }
  return value < 1_000_000 ? `${value.toFixed(2)} m²` : `${(value / 1_000_000).toFixed(2)} km²`;
}

function toGeographicPoints(
  points: readonly MeasurementPoint[],
  transformer: GeographicCoordinateTransformer,
): MeasurementPoint[] | null {
  const lngLat: MeasurementPoint[] = [];
  for (const point of points) {
    const coordinate = transformer.inverse(point);
    if (!coordinate || !isGeographicPoint(coordinate)) return null;
    lngLat.push(coordinate);
  }
  return lngLat;
}

function calculateGeodesicLength(
  points: readonly MeasurementPoint[],
  geodesic: GeodesicInstance,
): number | null {
  if (points.length < 2) return null;

  let total = 0;
  let previous = points[0];
  if (!isGeographicPoint(previous)) return null;
  for (let index = 1; index < points.length; index++) {
    const point = points[index];
    if (!isGeographicPoint(point)) return null;
    if (point[0] === previous[0] && point[1] === previous[1]) continue;

    const segment = geodesicDistanceMeters(geodesic, previous, point);
    if (segment === null) return null;
    total += segment;
    previous = point;
  }
  return Number.isFinite(total) ? total : null;
}

function normalizeRing(points: readonly MeasurementPoint[]): MeasurementPoint[] | null {
  const ring: MeasurementPoint[] = [];
  for (const point of points) {
    if (!isGeographicPoint(point)) return null;
    const previous = ring.at(-1);
    if (!previous || point[0] !== previous[0] || point[1] !== previous[1]) {
      ring.push([point[0], point[1]]);
    }
  }

  const first = ring[0];
  const last = ring.at(-1);
  if (ring.length > 1 && first[0] === last![0] && first[1] === last![1]) ring.pop();
  return ring.length >= 3 ? ring : null;
}

function isGeographicPoint(point: MeasurementPoint): boolean {
  return (
    Number.isFinite(point[0]) && Number.isFinite(point[1]) && point[1] >= -90 && point[1] <= 90
  );
}

export function interpolateGreatCircle(
  first: MeasurementPoint,
  second: MeasurementPoint,
): [number, number] | null {
  const firstVector = lngLatToVector(first);
  const secondVector = lngLatToVector(second);
  const dot = Math.max(-1, Math.min(1, dotProduct(firstVector, secondVector)));
  const angle = Math.acos(dot);
  const sinAngle = Math.sin(angle);
  if (sinAngle < 1e-12) return null;

  const firstWeight = Math.sin(angle * 0.5) / sinAngle;
  const secondWeight = firstWeight;
  const x = firstVector[0] * firstWeight + secondVector[0] * secondWeight;
  const y = firstVector[1] * firstWeight + secondVector[1] * secondWeight;
  const z = firstVector[2] * firstWeight + secondVector[2] * secondWeight;
  const longitude = Math.atan2(y, x) * (180 / Math.PI);
  const latitude = Math.atan2(z, Math.hypot(x, y)) * (180 / Math.PI);
  return Number.isFinite(longitude) && Number.isFinite(latitude) ? [longitude, latitude] : null;
}

function lngLatToVector(point: MeasurementPoint): [number, number, number] {
  const longitude = point[0] * (Math.PI / 180);
  const latitude = point[1] * (Math.PI / 180);
  const cosLatitude = Math.cos(latitude);
  return [Math.cos(longitude) * cosLatitude, Math.sin(longitude) * cosLatitude, Math.sin(latitude)];
}

function dotProduct(first: readonly number[], second: readonly number[]): number {
  return first[0] * second[0] + first[1] * second[1] + first[2] * second[2];
}

// CRS transforms normalize into the base world copy (±180° for geographic
// CRS) while the canvas pans across world copies with unwrapped coordinates.
// Shift a transformed point toward a reference copy so adjacent path points
// never jump a full world width across the canvas.
export function shiftTowardWorldCopy(
  point: [number, number],
  reference: MeasurementPoint,
  worldWidth: number,
): [number, number] {
  if (worldWidth <= 0) return point;
  let x = point[0];
  while (x - reference[0] > worldWidth / 2) x -= worldWidth;
  while (x - reference[0] < -worldWidth / 2) x += worldWidth;
  return x === point[0] ? point : [x, point[1]];
}
