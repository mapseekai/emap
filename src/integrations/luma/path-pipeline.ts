import type { MeshPaint } from '../../domain/geometry/mesh';
export type PathRenderMode = 'auto' | 'reference' | 'legacy';
export function useMsaaPath(paint: MeshPaint, mode: PathRenderMode, samples: number): boolean {
  const width = paint.width ?? 1;
  return (
    mode !== 'legacy' &&
    samples > 1 &&
    Number.isFinite(width) &&
    width > 0 &&
    paint.color[3] === 1 &&
    !paint.dash?.length &&
    !paint.arrow &&
    !paint.polygonFill
  );
}
export function opaquePathGroup(paint: MeshPaint): string {
  return 'path:' + paint.color.join(',');
}
