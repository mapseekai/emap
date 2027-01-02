import type { MeshPaint } from '../../domain/geometry/mesh';

export function isFilledCircle(paint: MeshPaint): boolean {
  return paint.filled !== false && !paint.marker?.length && !paint.markerStroke;
}

export function opaqueCircleGroup(
  paint: MeshPaint,
  enabled: boolean,
  pixelRatio: number,
): string | null {
  const radius = paint.radius ?? 4;
  if (
    !enabled ||
    !isFilledCircle(paint) ||
    paint.color[3] !== 1 ||
    !Number.isFinite(radius) ||
    !Number.isFinite(pixelRatio) ||
    pixelRatio <= 0 ||
    (radius - 0.5) * 0.7071067 - 1 / pixelRatio <= 0
  )
    return null;
  return paint.color.join(',');
}
