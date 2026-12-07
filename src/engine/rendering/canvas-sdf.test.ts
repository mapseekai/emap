// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CanvasSdfText } from './canvas-sdf';
import type { LabelFrame } from './labels/manager';
import type { SdfTextRaster } from './labels/text-types';

function setup() {
  const pixelsByCanvas = new WeakMap<HTMLCanvasElement, ImageData>();
  const putImageData = vi.fn<(pixels: ImageData, x: number, y: number) => void>();
  const composite = vi.fn<(image: HTMLCanvasElement, ...placement: number[]) => void>();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    const canvas = this;
    return {
      createImageData: (width: number, height: number): ImageData => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
        colorSpace: 'srgb',
      }),
      putImageData(image: ImageData, x: number, y: number) {
        pixelsByCanvas.set(canvas, image);
        putImageData(image, x, y);
      },
      drawImage: composite,
    } as unknown as ReturnType<HTMLCanvasElement['getContext']>;
  });

  const display = {
    drawImage: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    scale: vi.fn(),
  };
  const page = {
    data: Uint8Array.from([0, 0, 192, 255, 0]),
    width: 5,
    height: 1,
    version: 0,
    generation: 0,
  };
  const raster: SdfTextRaster = {
    mode: 'sdf',
    width: 3,
    height: 1,
    color: [1, 0, 0, 1],
    haloColor: [0, 0, 1, 0],
    haloWidth: 0,
    glyphs: [{ page, generation: 0, rect: [1, 0, 3, 1], plane: [0, 0, 3, 1], rangeCss: 8 }],
  };
  const frame: LabelFrame = {
    key: 'canvas-sdf',
    labels: [
      {
        ownerId: 'layer',
        featureId: 0,
        text: 'A',
        x: 20,
        y: 10,
        angle: Math.PI / 4,
        bounds: [17, 7, 23, 13],
        raster,
      },
    ],
  };
  const painter = new CanvasSdfText(document);
  const ctx = display as unknown as CanvasRenderingContext2D;
  const draw = (ratio = 1) => painter.drawLabels(ctx, frame, ratio);
  const measure = (ratio = 1, center: readonly [number, number] = [20.5, 10.5]) =>
    painter.drawDeviceText(ctx, raster, ratio, center);
  return {
    draw,
    measure,
    frame,
    display,
    raster,
    page,
    painter,
    putImageData,
    composite,
    pixelsByCanvas,
  };
}

afterEach(() => vi.restoreAllMocks());

describe('Canvas2D SDF text', () => {
  it('shades the 0.75 contour and retains coverage by size, DPR, and paint', () => {
    const { measure, display, raster, page, painter, putImageData } = setup();
    measure();
    const data = putImageData.mock.calls[0][0].data;
    expect(data[3]).toBe(0);
    expect(data[7]).toBeGreaterThan(125);
    expect(data[7]).toBeLessThan(140);
    expect(data.slice(8, 12)).toEqual(Uint8ClampedArray.of(255, 0, 0, 255));
    const bitmap: HTMLCanvasElement = display.drawImage.mock.calls[0][0];
    expect(display.drawImage).toHaveBeenCalledWith(bitmap, 19, 10);
    expect(painter.bytes).toBe(24);

    measure();
    page.version++;
    measure();
    expect(putImageData).toHaveBeenCalledOnce();

    page.data[3] = 210;
    measure(1.5, [20.25, 10.75]);
    expect(putImageData.mock.calls[1][0].width).toBe(5);
    expect(putImageData.mock.calls[1][0].height).toBe(2);
    const fractional = putImageData.mock.calls[1][0].data;
    expect(fractional[11]).toBeGreaterThan(0);
    expect(fractional[15]).toBeGreaterThan(fractional[11]);
    expect(fractional[15]).toBeLessThan(255);

    page.data[3] = 255;
    raster.color = [0, 1, 0, 1];
    measure();
    expect(putImageData.mock.calls[2][0].data.slice(8, 12)).toEqual(
      Uint8ClampedArray.of(0, 255, 0, 255),
    );
    painter.clear();
    expect(bitmap.width).toBe(0);
    expect(painter.bytes).toBe(0);
  });

  it('samples fractional measurement placement at device pixel centers', () => {
    const { display, measure, putImageData } = setup();
    measure(1, [11, 8.5]);

    const [{ data }] = putImageData.mock.calls[0];
    expect([data[3], data[7], data[11], data[15]]).toEqual([0, 0, 255, 0]);
    const bitmap: HTMLCanvasElement = display.drawImage.mock.calls[0][0];
    expect(display.drawImage).toHaveBeenLastCalledWith(bitmap, 9, 8);

    measure(1, [12, 8.5]);
    expect(putImageData).toHaveBeenCalledOnce();
    expect(display.drawImage).toHaveBeenLastCalledWith(bitmap, 10, 8);

    measure(1, [11.5, 8.5]);
    const [aligned] = putImageData.mock.calls[1];
    expect(aligned.width).toBe(3);
    expect(aligned.data[7]).toBeGreaterThan(125);
    expect(aligned.data[7]).toBeLessThan(140);
  });

  it('reuses the same fractional measurement phase when an integer pan changes the coordinate magnitude', () => {
    const { measure, display, putImageData } = setup();
    measure(1, [15.1, 8.375]);
    measure(1, [512.1, 8.375]);
    expect(putImageData).toHaveBeenCalledOnce();
    expect(display.drawImage.mock.calls[0][0]).toBe(display.drawImage.mock.calls[1][0]);
  });

  it('keeps the glyph interior transparent when drawing only its halo', () => {
    const { measure, display, page, raster, putImageData } = setup();
    page.data[2] = 160;
    raster.color = [1, 0, 0, 0];
    raster.haloColor = [0, 0, 1, 1];
    raster.haloWidth = 1;

    measure();
    const data = putImageData.mock.calls[0][0].data;
    expect(data[3]).toBe(0);
    expect(data.slice(4, 7)).toEqual(Uint8ClampedArray.of(0, 0, 255));
    expect(data[7]).toBeGreaterThan(125);
    expect(data[11]).toBe(0);
    expect(display.drawImage).toHaveBeenCalledOnce();
  });

  it('reuses one bitmap per label after compositing its halos before its fills', () => {
    const { draw, display, page, raster, frame, composite, pixelsByCanvas, putImageData } = setup();
    page.data[1] = 155;
    raster.haloColor = [0, 0, 1, 1];
    raster.haloWidth = 1;
    raster.glyphs = [
      { ...raster.glyphs[0], plane: [0.5, 0.5, 3, 1] },
      { ...raster.glyphs[0], plane: [1.5, 0.5, 3, 1] },
    ];
    draw();
    expect(composite).toHaveBeenCalledTimes(4);
    const colors = composite.mock.calls.map(([image]) => {
      const data = pixelsByCanvas.get(image)?.data;
      return data?.findIndex((channel) => channel === 255) ?? -1;
    });
    expect(colors.map((colorIndex) => colorIndex % 4)).toEqual([2, 2, 0, 0]);
    expect(display.translate).toHaveBeenCalledWith(20, 10);
    expect(display.rotate).toHaveBeenCalledWith(Math.PI / 4);
    expect(display.drawImage).toHaveBeenCalledOnce();
    const bitmap: HTMLCanvasElement = display.drawImage.mock.calls[0][0];

    frame.labels[0].x = 21.73;
    frame.labels[0].y = 13.31;
    draw();
    expect(display.translate).toHaveBeenLastCalledWith(21.73, 13.31);
    expect(display.drawImage.mock.calls[1][0]).toBe(bitmap);
    expect(display.drawImage).toHaveBeenCalledTimes(2);
    expect(composite).toHaveBeenCalledTimes(4);
    expect(putImageData).toHaveBeenCalledTimes(2);
  });

  it('evicts old bitmaps before retained glyphs and text exceed 8 MiB', () => {
    const { draw, display, raster, painter } = setup();
    raster.glyphs[0].plane = [0, 0, 512, 512];
    for (let n = 0; n < 9; n++) {
      raster.color = [1, 0, n / 8, 1];
      draw();
    }
    expect(painter.bytes).toBe(8 * 1024 ** 2);
    expect(display.drawImage.mock.calls[0][0].width).toBe(0);
    expect(display.drawImage.mock.calls.at(-1)?.[0].width).toBe(512);
    painter.clear();
  });

  it('ignores a stale quad and shades its replacement from the new generation', () => {
    const { measure, display, page, raster, putImageData } = setup();
    measure();
    page.generation++;
    page.data[3] = 0;
    measure();
    expect(display.drawImage).toHaveBeenCalledOnce();
    raster.glyphs[0].generation++;
    measure();
    expect(putImageData.mock.calls[1][0].data[11]).toBe(0);
    expect(display.drawImage).toHaveBeenCalledTimes(2);
  });
});
