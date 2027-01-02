import { RasterError } from './policy';
import { resolveRasterRanges, stretchRasterValue } from './statistics';
import type { RasterTilePlan } from './tile';
import type { RasterMetadata, RasterReadResult, RasterStyle } from './types';

export function colorizeRasterTile(
  metadata: RasterMetadata,
  plan: RasterTilePlan,
  result: RasterReadResult,
  style: RasterStyle = {},
  target?: Uint8ClampedArray<ArrayBuffer>,
): Uint8ClampedArray<ArrayBuffer> {
  const length = plan.width * plan.height * 4;
  if (target && target.length !== length)
    throw new RasterError('INVALID_RASTER_RENDER', 'RGBA target size does not match the tile.');
  const out = target ?? new Uint8ClampedArray(length);
  const window = plan.request.window,
    sourceIndices = plan.bands.map((band) => plan.request.samples.indexOf(band));
  const alphaIndex =
    metadata.alphaBand === null ? -1 : plan.request.samples.indexOf(metadata.alphaBand);
  const ranges = resolveRasterRanges(metadata, style, plan.bands);
  const palette = style.bands === undefined ? metadata.palette : undefined;
  const valid = (value: number) =>
    Number.isFinite(value) && (metadata.noData === null || value !== metadata.noData);
  const alphaBand = metadata.alphaBand;
  const alphaMax =
    alphaBand === null || plan.level.formats[alphaBand] === 3
      ? 1
      : 2 ** (plan.level.bits[alphaBand] - (plan.level.formats[alphaBand] === 2 ? 1 : 0)) - 1;
  const position: [number, number] = [0, 0];
  const gray = sourceIndices.length === 1;
  const red = result.data[sourceIndices[0]],
    green = result.data[sourceIndices[gray ? 0 : 1]],
    blue = result.data[sourceIndices[gray ? 0 : 2]];
  const alpha = alphaIndex < 0 ? undefined : result.data[alphaIndex];
  const rRange = ranges[0],
    gRange = ranges[gray ? 0 : 1],
    bRange = ranges[gray ? 0 : 2];
  if (style.resampling !== 'bilinear' || palette) {
    for (let y = 0; y < plan.height; y++)
      for (let x = 0; x < plan.width; x++) {
        const p = plan.locate(x + 0.5, y + 0.5, position);
        if (!p || p[0] < 0 || p[1] < 0 || p[0] >= plan.level.width || p[1] >= plan.level.height)
          continue;
        const sx = Math.floor(p[0]),
          sy = Math.floor(p[1]);
        if (sx < window[0] || sy < window[1] || sx >= window[2] || sy >= window[3]) continue;
        const index = (sy - window[1]) * result.width + sx - window[0];
        const rv = red[index],
          gv = green[index],
          bv = blue[index];
        if (!valid(rv) || (!gray && (!valid(gv) || !valid(bv)))) continue;
        const opacity = alpha ? (alpha[index] / alphaMax) * 255 : 255;
        // Uint8ClampedArray rounds 0.5 to zero. Do not overwrite RGB either
        // when this chunk would have produced a transparent partial pixel.
        if (target && (!Number.isFinite(opacity) || opacity <= 0.5)) continue;
        const offset = (y * plan.width + x) * 4;
        if (palette) {
          const entry = Math.floor(rv),
            count = palette.length / 3;
          out[offset] = palette[entry] / 257;
          out[offset + 1] = palette[count + entry] / 257;
          out[offset + 2] = palette[count * 2 + entry] / 257;
        } else {
          let r = stretchRasterValue(rv, rRange),
            g = gray ? r : stretchRasterValue(gv, gRange),
            b = gray ? r : stretchRasterValue(bv, bRange);
          if (plan.level.photometric === 0) {
            r = 255 - r;
            g = 255 - g;
            b = 255 - b;
          }
          out[offset] = r;
          out[offset + 1] = g;
          out[offset + 2] = b;
        }
        out[offset + 3] = Number.isFinite(opacity) ? opacity : 0;
      }
    return out;
  }

  for (let y = 0; y < plan.height; y++)
    for (let x = 0; x < plan.width; x++) {
      const p = plan.locate(x + 0.5, y + 0.5, position);
      if (!p || p[0] < 0 || p[1] < 0 || p[0] >= plan.level.width || p[1] >= plan.level.height)
        continue;
      const fx = p[0] - 0.5,
        fy = p[1] - 0.5;
      const left = Math.floor(fx),
        top = Math.floor(fy),
        u = fx - left,
        v = fy - top;
      let rSum = 0,
        gSum = 0,
        bSum = 0,
        weight = 0;
      for (let tap = 0; tap < 4; tap++) {
        const dx = tap & 1,
          dy = tap >> 1;
        const sx = Math.max(0, Math.min(plan.level.width - 1, left + dx));
        const sy = Math.max(0, Math.min(plan.level.height - 1, top + dy));
        if (sx < window[0] || sy < window[1] || sx >= window[2] || sy >= window[3]) continue;
        const index = (sy - window[1]) * result.width + sx - window[0];
        const rv = red[index],
          gv = green[index],
          bv = blue[index];
        if (!valid(rv) || (!gray && (!valid(gv) || !valid(bv)))) continue;
        const w = (dx ? u : 1 - u) * (dy ? v : 1 - v);
        rSum += rv * w;
        if (!gray) {
          gSum += gv * w;
          bSum += bv * w;
        }
        weight += w;
      }
      if (!weight) continue;
      const rv = rSum / weight,
        gv = gray ? rv : gSum / weight,
        bv = gray ? rv : bSum / weight;
      if (!Number.isFinite(rv) || !Number.isFinite(gv) || !Number.isFinite(bv)) continue;
      let r = stretchRasterValue(rv, rRange),
        g = gray ? r : stretchRasterValue(gv, gRange),
        b = gray ? r : stretchRasterValue(bv, bRange);
      if (plan.level.photometric === 0) {
        r = 255 - r;
        g = 255 - g;
        b = 255 - b;
      }
      const nx = Math.floor(p[0]),
        ny = Math.floor(p[1]);
      const opacity = alpha
        ? nx < window[0] || ny < window[1] || nx >= window[2] || ny >= window[3]
          ? NaN
          : (alpha[(ny - window[1]) * result.width + nx - window[0]] / alphaMax) * 255
        : 255;
      if (target && (!Number.isFinite(opacity) || opacity <= 0.5)) continue;
      const offset = (y * plan.width + x) * 4;
      out[offset] = r;
      out[offset + 1] = g;
      out[offset + 2] = b;
      out[offset + 3] = Number.isFinite(opacity) ? opacity : 0;
    }
  return out;
}
