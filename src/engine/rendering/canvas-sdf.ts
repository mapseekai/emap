import type { LabelFrame } from './labels/manager';
import type { SdfAtlasPage, SdfGlyphQuad, SdfTextRaster } from './labels/text-types';

const SHADED_TEXT_BYTES = 8 * 1024 ** 2;
const SHADED_TEXT_LIMIT = 4096;
const SDF_CUTOFF = 0.75;
const EDGE_GAMMA = 0.84;
const INTEGER_ORIGIN = [0, 0] as const;

type Point = readonly [number, number];

interface ShadedBitmap {
  canvas: HTMLCanvasElement;
  x: number;
  y: number;
}

function hasVisibleGlyphs(raster: SdfTextRaster): boolean {
  return (
    raster.glyphs.length > 0 &&
    (raster.color[3] > 0 || (raster.haloWidth > 0 && raster.haloColor[3] > 0)) &&
    raster.glyphs.every((glyph) => glyph.generation === glyph.page.generation)
  );
}

function splitPixel(value: number): Point {
  const pixel = Math.floor(value);
  const phase = Math.round((value - pixel) * 1e8) / 1e8;
  return phase === 1 ? [pixel + 1, 0] : [pixel, phase];
}

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function smoothstep(min: number, max: number, value: number): number {
  const t = clampUnit((value - min) / (max - min));
  return t * t * (3 - 2 * t);
}

/** Owns Canvas2D coverage bitmaps for the same SDF glyph quads submitted to the GPU. */
export class CanvasSdfText {
  private readonly images = new Map<string, ShadedBitmap>();
  private readonly ids = new WeakMap<SdfAtlasPage | SdfTextRaster, number>();
  private nextId = 0;
  private imageBytes = 0;

  constructor(private readonly document: Document) {}

  get bytes(): number {
    return this.imageBytes;
  }

  drawLabels(ctx: CanvasRenderingContext2D, frame: LabelFrame, ratio: number): void {
    ctx.save();
    try {
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      ctx.imageSmoothingEnabled = true;
      for (const { raster, x, y, angle, scale = 1 } of frame.labels) {
        if (!hasVisibleGlyphs(raster)) continue;
        const image = this.textImage(raster, ratio, scale, INTEGER_ORIGIN);
        if (image && angle === 0) {
          const { canvas } = image;
          ctx.drawImage(
            canvas,
            x + image.x / ratio,
            y + image.y / ratio,
            canvas.width / ratio,
            canvas.height / ratio,
          );
          continue;
        }
        ctx.save();
        try {
          ctx.translate(x, y);
          ctx.rotate(angle);
          if (image) {
            const { canvas } = image;
            ctx.drawImage(
              canvas,
              image.x / ratio,
              image.y / ratio,
              canvas.width / ratio,
              canvas.height / ratio,
            );
          } else {
            ctx.scale(scale, scale);
            this.drawText(ctx, raster, ratio, scale);
          }
        } finally {
          ctx.restore();
        }
      }
    } finally {
      ctx.restore();
    }
  }

  /** Samples coverage at the actual device pixel centers of an unrotated overlay. */
  drawDeviceText(
    ctx: CanvasRenderingContext2D,
    raster: SdfTextRaster,
    ratio: number,
    center: Point,
  ): void {
    if (!hasVisibleGlyphs(raster)) return;
    // Ignore floating-point projection noise when reusing a phase after an integer-pixel pan.
    const [x, phaseX] = splitPixel(center[0]);
    const [y, phaseY] = splitPixel(center[1]);
    const image = this.textImage(raster, ratio, 1, [phaseX, phaseY]);
    ctx.save();
    try {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (image) ctx.drawImage(image.canvas, x + image.x, y + image.y);
      else this.drawText(ctx, raster, ratio, 1, center);
    } finally {
      ctx.restore();
    }
  }

  private id(value: SdfAtlasPage | SdfTextRaster): number {
    let id = this.ids.get(value);
    if (id === undefined) {
      id = this.nextId++;
      this.ids.set(value, id);
    }
    return id;
  }

  private cached(key: string): ShadedBitmap | undefined {
    const entry = this.images.get(key);
    if (entry) {
      this.images.delete(key);
      this.images.set(key, entry);
    }
    return entry;
  }

  private remember(key: string, entry: ShadedBitmap): void {
    const bytes = entry.canvas.width * entry.canvas.height * 4;
    for (const [oldKey, { canvas }] of this.images) {
      if (this.imageBytes + bytes <= SHADED_TEXT_BYTES && this.images.size < SHADED_TEXT_LIMIT)
        break;
      this.imageBytes -= canvas.width * canvas.height * 4;
      canvas.width = canvas.height = 0;
      this.images.delete(oldKey);
    }
    this.images.set(key, entry);
    this.imageBytes += bytes;
  }

  private textImage(
    raster: SdfTextRaster,
    ratio: number,
    scale: number,
    phase: Point,
  ): ShadedBitmap | undefined {
    const generations = raster.glyphs.map((glyph) => glyph.generation).join(',');
    const key = [
      'text',
      this.id(raster),
      generations,
      ratio,
      scale,
      ...phase,
      raster.color.join(','),
      raster.haloColor.join(','),
      raster.haloWidth,
    ].join(':');
    const cached = this.cached(key);
    if (cached) return cached;

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const {
      plane: [x, y, w, h],
    } of raster.glyphs) {
      minX = Math.min(minX, x - w / 2);
      maxX = Math.max(maxX, x + w / 2);
      minY = Math.min(minY, y - h / 2);
      maxY = Math.max(maxY, y + h / 2);
    }
    const toDevice = ratio * scale;
    const x = Math.floor(minX * toDevice + phase[0]);
    const y = Math.floor(minY * toDevice + phase[1]);
    const width = Math.ceil(maxX * toDevice + phase[0]) - x;
    const height = Math.ceil(maxY * toDevice + phase[1]) - y;
    // A very wide label can still draw its individual glyphs.
    if (width > 4096 || height > 4096 || width * height * 4 > SHADED_TEXT_BYTES) return;
    const canvas = this.document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Failed to create a Canvas2D text bitmap.');
    this.drawText(ctx, raster, ratio, scale, [phase[0] - x, phase[1] - y]);
    const bitmap = { canvas, x, y };
    this.remember(key, bitmap);
    return bitmap;
  }

  private drawText(
    ctx: CanvasRenderingContext2D,
    raster: SdfTextRaster,
    ratio: number,
    scale: number,
    deviceCenter?: Point,
  ): void {
    const toDevice = scale * ratio;
    for (const outline of [true, false]) {
      const paint = outline ? raster.haloColor : raster.color;
      const haloWidth = outline ? raster.haloWidth * toDevice : 0;
      if (paint[3] <= 0 || (outline && haloWidth === 0)) continue;
      const style = paint.join(':');
      for (const glyph of raster.glyphs) {
        const [x, y, width, height] = glyph.plane;
        const left = x - width / 2;
        const top = y - height / 2;
        if (deviceCenter) {
          const deviceLeft = deviceCenter[0] + left * toDevice;
          const deviceTop = deviceCenter[1] + top * toDevice;
          const pixelX = Math.floor(deviceLeft);
          const pixelY = Math.floor(deviceTop);
          const phase = [deviceLeft - pixelX, deviceTop - pixelY] as const;
          const bitmap = this.glyphImage(glyph, ratio, scale, paint, haloWidth, style, phase);
          const columns = Math.ceil(phase[0] + width * toDevice);
          const rows = Math.ceil(phase[1] + height * toDevice);
          ctx.drawImage(bitmap, pixelX, pixelY, columns, rows);
        } else {
          const bitmap = this.glyphImage(glyph, ratio, scale, paint, haloWidth, style);
          ctx.drawImage(bitmap, left, top, width, height);
        }
      }
    }
  }

  private glyphImage(
    glyph: SdfGlyphQuad,
    ratio: number,
    scale: number,
    paint: SdfTextRaster['color'],
    haloWidth: number,
    style: string,
    phase?: readonly [number, number],
  ): HTMLCanvasElement {
    const { page, rect, plane, generation } = glyph;
    const scaleToDevice = scale * ratio;
    const range = glyph.rangeCss * scaleToDevice;
    const effectiveWidth = plane[2] * scaleToDevice;
    const effectiveHeight = plane[3] * scaleToDevice;
    const key = [
      this.id(page),
      generation,
      ...rect,
      effectiveWidth,
      effectiveHeight,
      range,
      ratio,
      haloWidth,
      style,
      ...(phase ?? []),
    ].join(':');
    const cached = this.cached(key);
    if (cached) return cached.canvas;

    const columns = Math.max(1, Math.ceil(effectiveWidth + (phase?.[0] ?? 0)));
    const rows = Math.max(1, Math.ceil(effectiveHeight + (phase?.[1] ?? 0)));
    let width = columns;
    let height = rows;
    const downsample = Math.sqrt(SHADED_TEXT_BYTES / (width * height * 4));
    if (downsample < 1) {
      // Keep even an unusually large glyph within the bitmap budget.
      width = Math.max(1, Math.floor(width * downsample));
      height = Math.max(1, Math.floor(height * downsample));
    }
    const bitmap = this.document.createElement('canvas');
    bitmap.width = width;
    bitmap.height = height;
    const ctx = bitmap.getContext('2d');
    if (!ctx) throw new Error('Failed to create a Canvas2D glyph bitmap.');
    const pixels = ctx.createImageData(width, height);
    const [atlasX, atlasY, atlasWidth, atlasHeight] = rect;
    const [red, green, blue, alpha] = paint.map((channel) => channel * 255);
    const stepX = phase ? columns / (width * effectiveWidth) : 1 / width;
    const stepY = phase ? rows / (height * effectiveHeight) : 1 / height;
    const offsetX = phase ? phase[0] / effectiveWidth : 0;
    const offsetY = phase ? phase[1] / effectiveHeight : 0;
    for (let y = 0; y < height; y++) {
      const sourceY = Math.max(
        0,
        Math.min(
          page.height - 1,
          atlasY + clampUnit((y + 0.5) * stepY - offsetY) * atlasHeight - 0.5,
        ),
      );
      const top = Math.floor(sourceY);
      const row0 = top * page.width;
      const row1 = Math.min(top + 1, page.height - 1) * page.width;
      const ty = sourceY - top;
      for (let x = 0; x < width; x++) {
        const sourceX = Math.max(
          0,
          Math.min(
            page.width - 1,
            atlasX + clampUnit((x + 0.5) * stepX - offsetX) * atlasWidth - 0.5,
          ),
        );
        const left = Math.floor(sourceX);
        const right = Math.min(left + 1, page.width - 1);
        const tx = sourceX - left;
        const sampleTop = page.data[row0 + left] * (1 - tx) + page.data[row0 + right] * tx;
        const sampleBottom = page.data[row1 + left] * (1 - tx) + page.data[row1 + right] * tx;
        const distance = ((sampleTop * (1 - ty) + sampleBottom * ty) / 255 - SDF_CUTOFF) * range;
        const coverage =
          haloWidth > 0
            ? Math.min(
                smoothstep(-haloWidth - EDGE_GAMMA, -haloWidth + EDGE_GAMMA, distance),
                1 - smoothstep(0, 2 * EDGE_GAMMA, distance),
              )
            : smoothstep(-EDGE_GAMMA, EDGE_GAMMA, distance);
        if (coverage <= 0) continue;
        const at = (y * width + x) * 4;
        pixels.data[at] = red;
        pixels.data[at + 1] = green;
        pixels.data[at + 2] = blue;
        pixels.data[at + 3] = alpha * coverage;
      }
    }
    ctx.putImageData(pixels, 0, 0);
    this.remember(key, { canvas: bitmap, x: 0, y: 0 });
    return bitmap;
  }

  clear(): void {
    for (const { canvas } of this.images.values()) canvas.width = canvas.height = 0;
    this.images.clear();
    this.imageBytes = 0;
  }
}
