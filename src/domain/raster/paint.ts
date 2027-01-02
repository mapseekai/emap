import type { RasterMetadata, RasterStyle } from './types';
import { RasterError } from './policy';
export function rasterBands(metadata: RasterMetadata, style: RasterStyle): readonly number[] {
  if (style.bands) return style.bands;
  if (metadata.palette) return [0];
  const available = Array.from({ length: metadata.levels[0].samples }, (_, i) => i).filter(
    (band) => band !== metadata.alphaBand,
  );
  return available.length >= 3 ? available.slice(0, 3) : available.slice(0, 1);
}
export function validateRasterStyle(metadata: RasterMetadata, style: RasterStyle): void {
  if (
    style.stretch !== undefined &&
    !['auto', 'minmax', 'percentile', 'none'].includes(style.stretch)
  )
    throw new RasterError('INVALID_RASTER_STYLE', 'Unknown stretch mode.');
  const bands = rasterBands(metadata, style);
  if (
    ![1, 3].includes(bands.length) ||
    bands.some((b) => !Number.isInteger(b) || b < 0 || b >= metadata.levels[0].samples)
  )
    throw new RasterError('INVALID_RASTER_STYLE', 'Select one grayscale band or three RGB bands.');
  if (
    style.opacity !== undefined &&
    (!Number.isFinite(style.opacity) || style.opacity < 0 || style.opacity > 1)
  )
    throw new RasterError('INVALID_RASTER_STYLE', 'Opacity must be between 0 and 1.');
  if (style.resampling !== undefined && !['nearest', 'bilinear'].includes(style.resampling))
    throw new RasterError('INVALID_RASTER_STYLE', 'Unknown resampling method.');
  if (
    style.ranges &&
    (style.ranges.length !== bands.length ||
      style.ranges.some((r) => r.length !== 2 || !r.every(Number.isFinite) || r[1] <= r[0]))
  )
    throw new RasterError(
      'INVALID_RASTER_STYLE',
      'Provide one finite increasing display range per selected band.',
    );
}
