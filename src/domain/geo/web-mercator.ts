const WGS84_SEMI_MAJOR_AXIS = 6378137;
const RADIANS_TO_DEGREES = 180 / Math.PI;

export function webMercatorLongitude(x: number): number {
  return (x / WGS84_SEMI_MAJOR_AXIS) * RADIANS_TO_DEGREES;
}

export function webMercatorLatitude(y: number): number {
  return RADIANS_TO_DEGREES * (Math.PI * 0.5 - 2 * Math.atan(Math.exp(-y / WGS84_SEMI_MAJOR_AXIS)));
}
