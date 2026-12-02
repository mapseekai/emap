// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NullDevice } from '@luma.gl/core/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import { CanvasSdfText } from '../../../src/engine/rendering/canvas-sdf';
import { SdfLabelAtlas } from '../../../src/engine/rendering/labels/atlas';
import type { PlacedLabel } from '../../../src/engine/rendering/labels/manager';
import { GlyphStore } from '../../../src/integrations/glyphs/glyph-store';
import { GpuTextRenderer } from '../../../src/integrations/luma/text-renderer';

afterEach(() => vi.restoreAllMocks());

it('preserves the signed bearing and draws the maximum halo through the padded glyph quad', async () => {
  const bytes = new Uint8Array(readFileSync('test/fixtures/glyphs/NotoCJK/0-255.pbf'));
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(bytes));
  const image = vi.fn<(data: ImageData) => void>();
  const context = {
    canvas: document.createElement('canvas'),
    fillStyle: '',
    clearRect() {},
    fillRect() {},
    getImageData() {
      return { data: this.fillStyle === 'transparent' ? [0, 0, 0, 0] : [255, 255, 255, 255] };
    },
    createImageData(width: number, height: number): ImageData {
      return { width, height, colorSpace: 'srgb', data: new Uint8ClampedArray(width * height * 4) };
    },
    putImageData: image,
    drawImage() {},
    save() {},
    restore() {},
    setTransform() {},
  };
  const ctx = context as unknown as CanvasRenderingContext2D;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    ctx as unknown as ReturnType<HTMLCanvasElement['getContext']>,
  );
  const source = new GlyphStore(
    { url: 'https://example.test/{fontstack}/{range}.pbf' },
    (error) => {
      throw error;
    },
  );
  const stack = ['NotoCJK'];
  await source.load(stack, 65, new AbortController().signal);
  const atlas = new SdfLabelAtlas(source, stack, document);
  const raster = atlas.get('A', { fontSize: 14, color: 'transparent', haloWidth: 3.5 }, 24 / 14);
  assert(raster);
  const [quad] = raster.glyphs;
  expect(quad.rect).toEqual([1, 1, 22, 25]);
  expect(quad.plane.map((coordinate) => coordinate * (24 / 14))).toEqual([0.5, 2.5, 22, 25]);
  const { page } = quad;
  const borderRow = page.data.subarray(page.width + 1, page.width + 23);
  const firstBitmapRow = page.data.subarray(2 * page.width + 2, 2 * page.width + 22);
  expect(borderRow).toEqual(new Uint8Array(22));
  expect(Math.max(...firstBitmapRow)).toBe(125);

  const canvas = new CanvasSdfText(document);
  canvas.drawDeviceText(ctx, raster, 24 / 14, [20.5, 20]);
  expect(image).toHaveBeenCalledOnce();
  const [coverage] = image.mock.calls[0];
  expect([coverage.width, coverage.height]).toEqual([22, 25]);
  expect(coverage.data[4 * 10 + 3]).toBe(128);
  expect(coverage.data[4 * (coverage.width + 10) + 3]).toBe(255);

  for (const backend of ['webgl', 'webgpu'] as const) {
    const device = new NullDevice({});
    const buffers = vi.spyOn(device, 'createBuffer');
    const createVertexArray = device.createVertexArray.bind(device);
    vi.spyOn(device, 'createVertexArray').mockImplementation((props) => {
      const array = createVertexArray(props);
      const slots = new Map(props.bufferLayout.map(({ name }, slot) => [name, slot]));
      array.getBufferSlot = (name) => slots.get(name) ?? null;
      return array;
    });
    const renderer = new GpuTextRenderer(device, backend);
    const pass = device.getDefaultRenderPass();
    try {
      const label: PlacedLabel = {
        ownerId: 'point',
        featureId: 0,
        text: 'A',
        x: 20,
        y: 20,
        angle: 0,
        raster,
        bounds: [0, 0, 40, 40],
      };
      renderer.draw(pass, { key: 'halo', labels: [label] }, 40, 40, 1, { width: 40, height: 40 });
      const glyphBuffer = buffers.mock.results.find(
        ({ value }) => value.id === 'emap-sdf-glyphs',
      )?.value;
      const poseBuffer = buffers.mock.results.find(
        ({ value }) => value.id === 'emap-sdf-poses',
      )?.value;
      assert(glyphBuffer && poseBuffer);
      const values = new Float32Array((await glyphBuffer.readAsync()).buffer);
      const pose = new Float32Array((await poseBuffer.readAsync()).buffer);
      expect(values[0]).toBeCloseTo((22 * 14) / 24);
      expect(values[1]).toBeCloseTo((25 * 14) / 24);
      expect(pose[1]).toBeCloseTo(20 + (2.5 * 14) / 24);
      expect(values.slice(2, 6)).toEqual(
        new Float32Array([1, 1, 23, 26].map((v) => v / page.width)),
      );
      expect(renderer.stats.drawCalls).toBe(1);
    } finally {
      pass.end();
      renderer.dispose();
      device.destroy();
    }
  }
  canvas.clear();
  atlas.dispose();
  source.dispose();
});
