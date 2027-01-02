// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { it, expect, vi, afterEach } from 'vitest';
import { GlyphStore } from '../../../src/integrations/glyphs/glyph-store';
import { createTextRenderer } from '../../../src/runtime/plugins/display/sdf';
import { createDataTable } from '../../../src/domain/data/table';
import type { DataLayer, VectorDataset } from '../../../src/domain/data/dataset';
import { DatasetSpatialIndex } from '../../../src/engine/query/spatial/dataset-index';
import { Scene, type SceneFrame } from '../../../src/engine/rendering/scene/scene';
import { frameProbe } from './frame-probe';

const bytes = new Uint8Array(readFileSync('test/fixtures/glyphs/NotoCJK/0-255.pbf'));
const fontStack = ['NotoCJK'];
const options = {
  url: 'https://example.test/{fontstack}/{range}.pbf',
  defaultFontStack: fontStack,
};
const scenes: Scene[] = [];
afterEach(() => {
  for (const scene of scenes.splice(0)) scene.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function setup() {
  const output = frameProbe(200, 100),
    report = vi.fn();
  const native: DataLayer = {
    id: 'labels',
    name: 'readings',
    sourceId: 'text',
    layout: 'XY',
    featureIds: [1, 2, 3],
    geometry_type: 'point',
    shapes: {
      xx: Float64Array.of(5, 5, 12),
      yy: Float64Array.of(5, 5, 5),
      featureOffsets: Uint32Array.of(0, 1, 2, 3),
    },
    data: createDataTable([
      { title: '12 m', priority: 1 },
      { title: '15 m', priority: 4 },
      { title: '12 m', priority: 0 },
    ]),
  };
  const dataset: VectorDataset = {
    kind: 'vector',
    id: 'raw',
    name: 'points',
    layers: [native],
    info: {},
  };
  const index = new DatasetSpatialIndex(dataset);
  const frame: SceneFrame = {
    width: 200,
    height: 100,
    pixelRatio: 1.25,
    box: [0, 0, 20, 10],
    layers: [
      {
        index,
        layer: native,
        spec: {
          id: 'labels',
          type: 'circle',
          source: 'text',
          label: {
            field: 'title',
            fontSize: 12,
            fontStack,
            priority: ['get', 'priority'],
            haloWidth: 1,
          },
        },
      },
    ],
  };
  const invalidate = vi.fn(() => scene.render(frame));
  const scene = new Scene(output.container, 'canvas2d', invalidate, report);
  scenes.push(scene);
  await scene.initialize();
  const text = createTextRenderer(options, document, invalidate, report);
  const drop = scene.installText(text);
  const { api } = output.contexts.get(scene.canvas)!;
  return { index, frame, invalidate, scene, drop, report, api, contexts: output.contexts };
}
it('uses native geometry and feature-priority fallback until the range arrives, then replays colored glyph coverage without camera input', async () => {
  const pending = Promise.withResolvers<Response>();
  const fetchRange = vi.fn((_url: string) => pending.promise);
  vi.stubGlobal('fetch', fetchRange);
  const { api, contexts, scene, frame, report, drop, index } = await setup();
  expect(api.arc).toHaveBeenCalledTimes(3);
  expect(api.fillText.mock.calls.map(([text]) => text)).toEqual(['15 m', '12 m']);
  expect(api.translate.mock.calls).toEqual([
    [50, 38],
    [120, 38],
  ]);
  expect(api.strokeText.mock.calls).toEqual(api.fillText.mock.calls);
  expect(api.drawImage).not.toHaveBeenCalled();
  expect(scene.stats().pending).toBe(1);
  expect(fetchRange).toHaveBeenCalledOnce();
  expect(String(fetchRange.mock.calls[0][0])).toContain('NotoCJK/0-255.pbf');
  const fallback = api.fillText.mock.calls.length;
  pending.resolve(new Response(bytes));
  await vi.waitFor(() => expect(api.drawImage).toHaveBeenCalledTimes(2));
  expect(scene.stats().pending).toBe(0);
  expect(api.fillText).toHaveBeenCalledTimes(fallback);
  expect(api.arc).toHaveBeenCalledTimes(6);
  const masks = Array.from(contexts.values()).flatMap(({ api }) =>
    api.putImageData.mock.calls.map(([pixels]) => pixels as ImageData),
  );
  expect(masks.length).toBeGreaterThan(0);
  const alphas = new Set(
    masks.flatMap((image) => Array.from(image.data).filter((_v, i) => i % 4 === 3)),
  );
  expect(alphas.has(0)).toBe(true);
  expect(alphas.has(255)).toBe(true);
  expect([...alphas].some((alpha) => alpha > 0 && alpha < 255)).toBe(true);
  const count = masks.length;
  const bitmap = api.drawImage.mock.calls[0][0];
  scene.render(frame);
  expect(api.drawImage.mock.calls[2][0]).toBe(bitmap);
  expect(
    Array.from(contexts.values()).reduce((n, c) => n + c.api.putImageData.mock.calls.length, 0),
  ).toBe(count);
  expect(fetchRange).toHaveBeenCalledOnce();
  expect(report).not.toHaveBeenCalled();
  drop();
  scene.render(frame);
  expect(api.fillText.mock.calls.slice(-2).map(([text]) => text)).toEqual(['15 m', '12 m']);
  scene.dispose();
  index.dispose();
});

it('draws a stationary annotation after 256 competing PBF ranges release capacity', async () => {
  frameProbe();
  const gate = Promise.withResolvers<void>();
  const fetchRange = vi.fn(async (url: string) => {
    if (url.includes('/NotoCJK/')) return new Response(bytes);
    await gate.promise;
    return new Response();
  });
  vi.stubGlobal('fetch', fetchRange);
  const observers = vi.spyOn(GlyphStore.prototype, 'waitForCapacity');
  const report = vi.fn(),
    ready = vi.fn();
  const render = createTextRenderer(options, document, ready, report);
  const text = '12 m';
  const draw = () => {
    render.begin();
    try {
      return render.lookup(text, { fontSize: 12 }, 1);
    } finally {
      render.end();
    }
  };
  const layers = Array.from({ length: 256 }, (_, id) => 'Other ' + id);
  render.begin();
  for (const stack of layers) render.lookup('A', { fontStack: [stack] }, 1);
  render.end();
  try {
    expect(draw()).toBeUndefined();
    await vi.waitFor(() => expect(fetchRange).toHaveBeenCalledTimes(4));
    expect(observers).toHaveBeenCalled();
    expect(render.pending).toBe(257);
    expect(draw()).toBeUndefined();
    expect(render.pending).toBe(257);
    expect(fetchRange.mock.calls.every(([url]) => !url.includes('NotoCJK'))).toBe(true);
    gate.resolve();
    await vi.waitFor(() => expect(draw()).toBeDefined());
    expect(fetchRange).toHaveBeenCalledTimes(257);
    expect(render.pending).toBe(0);
    expect(ready).toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  } finally {
    gate.resolve();
    render.dispose();
  }
});
it('honors a negative glyph range TTL and retries on the next paint after expiry without an idle request loop', async () => {
  vi.useFakeTimers();
  frameProbe();
  const fetchRange = vi
    .fn(async () => new Response(bytes))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', fetchRange);
  const errors = vi.fn(),
    ready = vi.fn();
  const renderer = createTextRenderer(options, document, ready, errors);
  const draw = () => {
    renderer.begin();
    try {
      return renderer.lookup('12 m', { fontSize: 12 }, 1);
    } finally {
      renderer.end();
    }
  };
  try {
    expect(draw()).toBeUndefined();
    await vi.waitFor(() => expect(errors).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(10000);
    expect(draw()).toBeUndefined();
    expect(ready.mock.calls.length).toBeLessThanOrEqual(1);
    expect(renderer.pending).toBe(0);
    await vi.advanceTimersByTimeAsync(50000);
    expect(fetchRange).toHaveBeenCalledOnce();
    expect(draw()).toBeUndefined();
    await vi.waitFor(() => expect(draw()).toBeDefined());
    expect(fetchRange).toHaveBeenCalledTimes(2);
    expect(errors).toHaveBeenCalledOnce();
  } finally {
    renderer.dispose();
  }
});
it.each(['remove', 'close'])(
  'aborts a pending glyph range on %s and ignores delivery after provider teardown',
  async (action) => {
    const pending = Promise.withResolvers<Response>();
    const fetchRange = vi.fn((_url: string, _init?: RequestInit) => pending.promise);
    vi.stubGlobal('fetch', fetchRange);
    const { scene, frame, drop, report, api, invalidate, index } = await setup();
    scene.render(frame);
    await vi.waitFor(() => expect(fetchRange).toHaveBeenCalledOnce());
    const signal = fetchRange.mock.calls[0][1]?.signal;
    expect(signal?.aborted).toBe(false);
    expect(scene.stats().pending).toBe(1);
    if (action === 'remove') drop();
    else scene.dispose();
    expect(scene.stats().pending).toBe(0);
    const redraws = invalidate.mock.calls.length;
    expect(signal?.aborted).toBe(true);
    pending.resolve(new Response(bytes));
    await pending.promise;
    await Promise.resolve();
    expect(invalidate).toHaveBeenCalledTimes(redraws);
    expect(report).not.toHaveBeenCalled();
    expect(api.drawImage).not.toHaveBeenCalled();
    scene.dispose();
    index.dispose();
  },
);
