// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GlyphStore } from '../../integrations/glyphs/glyph-store';
import { SdfLabelAtlas } from './labels/atlas';
import { MeasurementText } from './measurement-text';
import type { MeasurementOverlayState } from './painter';

const fixture = new Uint8Array(readFileSync('test/fixtures/glyphs/NotoCJK/0-255.pbf'));
const state: MeasurementOverlayState = {
  mode: 'length',
  vertices: [
    [0, 0],
    [1, 0],
  ],
  committedPath: [
    [0, 0],
    [1, 0],
  ],
  previewPath: null,
  fillPath: null,
  segmentLabels: [],
  label: '12 m',
  labelCoord: [1, 0],
  completed: true,
  drawColor: '#243447',
};

beforeEach(() => {
  const prototype: { getContext(id: '2d'): CanvasRenderingContext2D | null } =
    HTMLCanvasElement.prototype;
  vi.spyOn(prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return {
      canvas: this,
      clearRect() {},
      fillRect() {},
      getImageData: () => ({ data: [36, 52, 71, 255] }),
    } as unknown as CanvasRenderingContext2D;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function setup() {
  const report = vi.fn();
  const store = new GlyphStore({ url: 'https://example.test/{fontstack}/{range}.pbf' }, report);
  const atlas = new SdfLabelAtlas(store, ['NotoCJK'], document);
  const draw = () => measurement.request(state, 1)(state.label!, 12, state.drawColor);
  let rendered: ReturnType<typeof draw> = null;
  const invalidate = vi.fn(() => {
    rendered = draw();
  });
  const measurement = new MeasurementText(atlas, invalidate, report);
  return { measurement, store, report, invalidate, draw, rendered: () => rendered };
}

it('draws a stationary measurement after a saturated range queue frees a slot', async () => {
  const release = Promise.withResolvers<void>();
  const fetchGlyph = vi.fn(async (url: string) => {
    if (url.includes('/NotoCJK/')) return new Response(fixture);
    await release.promise;
    return new Response();
  });
  vi.stubGlobal('fetch', fetchGlyph);
  const { measurement, store, draw, rendered, report } = setup();
  const busy = Promise.allSettled(
    Array.from({ length: 256 }, (_, index) =>
      store.load(['Other Layers'], 0x10000 + index * 256, new AbortController().signal),
    ),
  );
  try {
    expect(draw()).toBeNull();
    await Promise.resolve();
    expect(fetchGlyph).toHaveBeenCalledTimes(4);

    release.resolve();
    await busy;
    await vi.waitFor(() => expect(rendered()?.glyphs).toHaveLength(3));
    expect(fetchGlyph).toHaveBeenCalledTimes(257);
    expect(report).not.toHaveBeenCalled();
  } finally {
    measurement.dispose();
    store.dispose();
    release.resolve();
    await busy;
  }
});

it('tries an expired negative range on a later render of the same measurement', async () => {
  vi.useFakeTimers();
  const fetchGlyph = vi
    .fn(async () => new Response(fixture))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', fetchGlyph);
  const { measurement, store, draw, rendered, invalidate, report } = setup();
  try {
    expect(draw()).toBeNull();
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchGlyph).toHaveBeenCalledOnce();
    expect(invalidate.mock.calls.length).toBeLessThanOrEqual(1);
    expect(draw()).toBeNull();
    await vi.advanceTimersByTimeAsync(50_000);
    expect(fetchGlyph).toHaveBeenCalledOnce();

    expect(draw()).toBeNull();
    await vi.waitFor(() => expect(rendered()?.glyphs).toHaveLength(3));
    expect(fetchGlyph).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledOnce();
  } finally {
    measurement.dispose();
    store.dispose();
  }
});
