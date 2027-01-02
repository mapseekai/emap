// @vitest-environment jsdom
import { PbfWriter } from 'pbf';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTextRenderer } from '../../../src/runtime/plugins/display/sdf';
import { createViewer } from '../../../src/runtime/presets/viewer';
import { createGlyphPlugin } from '../../../src/runtime/plugins/display/glyphs';

const url = 'https://example.test/fonts/{fontstack}/{range}.pbf';
const drawImage = vi.fn();
beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    return Object.assign(Object.create(null), {
      canvas: this,
      getImageData: () => ({ data: Uint8ClampedArray.of(0, 0, 0, 255) }),
      createImageData: (width: number, height: number) => ({
        data: new Uint8ClampedArray(width * height * 4),
      }),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      putImageData: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      setTransform: vi.fn(),
      drawImage,
    });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('opens an empty viewer with no glyph requests and detaches a lazy text provider', async () => {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  const host = document.createElement('div');
  const map = await createViewer({ container: host, renderer: 'canvas2d', autoResize: false });
  try {
    const registration = map.use(createGlyphPlugin({ url }));
    await registration.ready;
    expect(request).not.toHaveBeenCalled();
    await registration.dispose();
    const next = map.use(createGlyphPlugin({ url }));
    await next.ready;
    await next.dispose();
    expect(request).not.toHaveBeenCalled();
  } finally {
    await map.dispose();
  }
});
it('loads, shades and reuses a real encoded PBF range across two frames', async () => {
  const writer = new PbfWriter();
  writer.writeMessage(
    1,
    (_, stack) => {
      stack.writeStringField(1, 'Example');
      stack.writeStringField(2, '0-255');
      stack.writeMessage(
        3,
        (id, glyph) => {
          glyph.writeVarintField(1, id);
          glyph.writeBytesField(2, new Uint8Array(49).fill(220));
          glyph.writeVarintField(3, 1);
          glyph.writeVarintField(4, 1);
          glyph.writeSVarintField(5, -2);
          glyph.writeSVarintField(6, -11);
          glyph.writeVarintField(7, 13);
        },
        65,
      );
    },
    0,
  );
  const request = vi.fn(async () => new Response(new Uint8Array(writer.finish())));
  vi.stubGlobal('fetch', request);
  const report = vi.fn(),
    redraw = vi.fn();
  const backend = createTextRenderer(
    { url, defaultFontStack: ['Example'] },
    document,
    redraw,
    report,
  );
  try {
    backend.begin();
    expect(backend.lookup('A', {}, 2)).toBeUndefined();
    expect(backend.lookup('AA', {}, 2)).toBeUndefined();
    backend.end();
    await vi.waitFor(() => expect(redraw).toHaveBeenCalledOnce());
    expect(request).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
    backend.begin();
    const raster = backend.lookup('A', {}, 2);
    expect(raster?.width).toBeGreaterThan(0);
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx || !raster) throw new Error('Missing shaded PBF glyph');
    raster.draw(ctx, 40, 50, 0);
    expect(drawImage).toHaveBeenCalled();
    backend.end();
    expect(request).toHaveBeenCalledOnce();
  } finally {
    backend.dispose();
  }
});
