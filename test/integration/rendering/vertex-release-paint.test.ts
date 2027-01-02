// @vitest-environment jsdom
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { createEditor } from '../../../src/runtime/presets/editor';
import { frameProbe } from './frame-probe';
import { Scene } from '../../../src/engine/rendering/scene/scene';
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function start(
  allow = true,
  stack: 'path' | 'dense' | 'point' | 'solid' | 'overlap' | 'diagonal' = 'path',
  wait = true,
) {
  vi.stubGlobal(
    'Path2D',
    class {
      readonly lineTo = vi.fn();
      readonly moveTo = vi.fn();
      readonly closePath = vi.fn();
      readonly rect = vi.fn();
    },
  );
  const output = frameProbe();
  const map = await createEditor({
    container: output.container,
    renderer: 'canvas2d',
    autoResize: false,
    pixelRatio: 1.5,
    crs: 'EPSG:4326',
    extent: [-4, -3, 4, 3],
    authorize: ({ operation }) => operation !== 'mutation.apply' || allow,
  });
  onTestFinished(() => map.dispose());
  const polygon = (id: string, x: number) => ({
    type: 'Feature',
    id,
    properties: { color: id === 'a' ? '#427' : '#149' },
    geometry: {
      type: 'Polygon',
      coordinates: [
        [
          [x, -0.2],
          [x + 0.2, -0.2],
          [x + 0.2, 0],
          [x, 0],
          [x, -0.2],
        ],
      ],
    },
  });
  // A large offscreen feature keeps the layer in the incremental-copy path.
  await map.addSource('zones', {
    type: 'vector',
    data: {
      type: 'FeatureCollection',
      features: [
        polygon('a', -0.2),
        polygon('b', 0),
        ...(stack === 'diagonal'
          ? [
              {
                type: 'Feature',
                id: 'crossing',
                properties: {},
                geometry: {
                  type: 'Polygon',
                  coordinates: [
                    [
                      [-1, -1],
                      [1, 1],
                      [1, -1],
                      [-1, -1],
                    ],
                  ],
                },
              },
            ]
          : []),
        ...(stack === 'dense'
          ? Array.from({ length: 4100 }, (_, i) => polygon(String(i), 1 + i / 4100))
          : []),
        {
          type: 'Feature',
          id: 'far',
          properties: {},
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                ...Array.from({ length: 66000 }, (_, i) => [
                  30 + Math.cos((i / 66000) * Math.PI * 2),
                  40 + Math.sin((i / 66000) * Math.PI * 2),
                ]),
                [31, 40],
              ],
            ],
          },
        },
      ],
    },
  });
  const solid = stack === 'solid' || stack === 'diagonal' || stack === 'overlap';
  map.addLayer({
    id: 'parcels',
    source: 'zones',
    type: 'fill',
    paint: solid
      ? { 'fill-color': '#2563eb' }
      : { 'fill-color': ['get', 'color'], 'fill-opacity': 0.65 },
  });
  if (stack === 'overlap')
    map.addLayer({
      id: 'overlay',
      source: 'zones',
      type: 'fill',
      paint: { 'fill-color': '#427' },
    });
  else if (!solid)
    map.addLayer({
      id: 'edge',
      source: 'zones',
      type: 'line',
      paint: { 'line-color': '#772233', 'line-width': 2 },
    });
  if (stack === 'point') {
    await map.addSource('poi', {
      type: 'vector',
      data: { type: 'Point', coordinates: [0.1, 0.1] },
    });
    map.addLayer({ id: 'marker', source: 'poi', type: 'circle' });
  }
  const { canvas } = output.bind(map);
  output.flush();
  await map.history.clear();
  map.tools.activate('vertex');
  const hit = map.editing.nearestVertex(map.project(0, 0))!;
  const { api, calls } = output.contexts.get(canvas)!;
  const clip = vi.fn();
  Object.assign(api, { clip });
  api.fill.mockClear();
  calls.length = 0;
  api.drawImage.mockClear();
  api.clearRect.mockClear();
  await map.editing.beginVertex(hit);
  map.editing.preview([0.08, 0.12]);
  if (wait) output.flush();
  return { map, canvas, output, api, hit, clip, calls };
}

it('presents an opaque polygon patch on the next frame with fresh hits and no duplicate paint', async () => {
  const { map, output, api, clip, calls } = await start(true, 'solid');
  const rendered = vi.fn();
  map.on('render', rendered);
  const before = map.rendering.stats().frames;
  await map.editing.finish();
  expect(clip).toHaveBeenCalledOnce();
  expect(calls).toEqual(['#2563eb', '#2563eb']);
  expect(rendered).not.toHaveBeenCalled();
  const pixel = map.project(0.08, 0.12);
  expect(map.queryRenderedFeatures(pixel, 1)).toEqual([]);
  output.flush();
  expect(api.clearRect).toHaveBeenCalledOnce();
  expect(rendered).toHaveBeenCalledOnce();
  expect(map.rendering.stats().frames).toBe(before + 1);
  expect(map.queryRenderedFeatures(pixel, 1)).toHaveLength(2);
  expect(map.editing.nearestVertex(pixel)?.coordinate).toEqual([0.08, 0.12]);
  map.rendering.requestRender();
  output.flush();
  expect(api.clearRect).toHaveBeenCalledTimes(2);
  await map.undoAsync();
  output.flush();
  expect(map.editing.nearestVertex(map.project(0, 0))?.coordinate).toEqual([0, 0]);
});

it('fills overlapping layers in order with independent even-odd paths and restores the context', async () => {
  const { map, api, calls } = await start(true, 'overlap');
  api.globalAlpha = 0.25;
  api.fillStyle = '#abc';
  const alpha: number[] = [];
  api.fill.mockImplementation(() => {
    alpha.push(api.globalAlpha);
    return calls.push(api.fillStyle);
  });
  await map.editing.finish();
  expect(calls).toEqual(['#2563eb', '#2563eb', '#427', '#427']);
  expect(alpha).toEqual([1, 1, 1, 1]);
  for (const args of api.fill.mock.calls) expect(args).toEqual([expect.any(Path2D), 'evenodd']);
  expect(api.globalAlpha).toBe(0.25);
  expect(api.fillStyle).toBe('#abc');
});

it('redraws the ordinary frame when a diagonal crosses the local replay edge', async () => {
  const { map, output, api, clip } = await start(true, 'diagonal');
  await map.editing.finish();
  expect(clip).toHaveBeenCalledOnce();
  output.flush();
  expect(api.clearRect).toHaveBeenCalledTimes(2);
});

it.each(['request', 'hide', 'camera', 'resize', 'undo', 'context'] as const)(
  'invalidates the painted patch before submission on %s',
  async (change) => {
    const { map, output, canvas, api, clip } = await start(true, 'solid');
    await map.editing.finish();
    expect(clip).toHaveBeenCalledOnce();
    if (change === 'request') map.rendering.requestRender();
    if (change === 'hide') map.setLayerVisibility('parcels', false);
    if (change === 'camera') map.jumpTo({ center: [0.1, 0.1], scale: 40 });
    if (change === 'resize') canvas.width++;
    if (change === 'undo') await map.undoAsync();
    if (change === 'context') Object.assign(api, { isContextLost: () => true });
    output.flush();
    expect(api.clearRect).toHaveBeenCalledTimes(2);
    if (change === 'hide')
      expect(map.queryRenderedFeatures(map.project(0.08, 0.12), 1)).toEqual([]);
  },
);

it('keeps the patch off the base until publication and preserves the ordinary next frame', async () => {
  const { map, canvas, api, output, hit, clip, calls } = await start();
  expect(clip).not.toHaveBeenCalled();
  expect(api.clearRect).not.toHaveBeenCalled();
  expect(map.features.snapshot(hit.feature)).toEqual(hit.snapshot);
  expect(calls).toEqual([]);
  await expect(map.editing.finish()).resolves.toMatchObject({ changed: true });
  expect(clip).toHaveBeenCalledOnce();
  const [x, y, w, h] = api.clearRect.mock.calls[0] as unknown as number[];
  expect(w).toBeLessThan(canvas.width);
  expect(h).toBeLessThan(canvas.height);
  expect([x, y, w, h].every(Number.isInteger)).toBe(true);
  expect(clip.mock.calls[0][0].rect).toHaveBeenCalledWith(x, y, w, h);
  expect(api.setTransform).toHaveBeenLastCalledWith(1.5, 0, 0, 1.5, 0, 0);
  expect(calls).toEqual(['#427', '#149', '#772233', '#772233']);
  expect(api.fill).toHaveBeenCalledWith(expect.any(Path2D), 'evenodd');
  const immediate = [...calls];
  calls.length = 0;
  expect(map.queryRenderedFeatures(map.project(0, 0), 1)).toEqual([]);
  output.flush();
  expect(api.clearRect).toHaveBeenCalledTimes(2);
  expect(calls).toEqual(immediate);
  expect(map.queryRenderedFeatures(map.project(0.08, 0.12), 1)).toHaveLength(4);
  await map.undoAsync();
  output.flush();
  expect(clip).toHaveBeenCalledTimes(2);
  await map.redoAsync();
  output.flush();
  expect(clip).toHaveBeenCalledTimes(3);
  expect(clip.mock.calls.filter((args) => args[0] instanceof Path2D)).toHaveLength(1);
  expect(map.rendering.stats().partialFrames).toBe(2);
  expect(map.queryRenderedFeatures(map.project(0.08, 0.12), 1)).toHaveLength(4);
});

it.each(['point', 'dense'] as const)('uses the ordinary frame for a %s stack', async (stack) => {
  const { map, api, clip, output } = await start(true, stack);
  await expect(map.editing.finish()).resolves.toMatchObject({ changed: true });
  expect(clip).not.toHaveBeenCalled();
  expect(api.clearRect).not.toHaveBeenCalled();
  output.flush();
  expect(api.clearRect).toHaveBeenCalledOnce();
  expect(map.queryRenderedFeatures(map.project(0.08, 0.12), 1).length).toBeGreaterThan(0);
});

it.each(['no-frame', 'different', 'preview-frame'] as const)(
  'paints the actual release path without a spare idle tick on %s',
  async (kind) => {
    const { map, output, api, clip } = await start(true, 'path', kind !== 'no-frame');
    const build = vi.spyOn(Scene.prototype, 'prepareVertexPaint');
    const next: [number, number] = [0.06, 0.14];
    map.editing.preview(next);
    expect(build).not.toHaveBeenCalled();
    if (kind === 'preview-frame') output.step();
    expect(build).not.toHaveBeenCalled();
    expect(clip).not.toHaveBeenCalled();
    await expect(map.editing.finish()).resolves.toMatchObject({ changed: true });
    expect(clip).toHaveBeenCalledOnce();
    expect(build).toHaveBeenCalledOnce();
    const shared = api.fill.mock.calls.map(([path]) => {
      const trace = path as unknown as {
        moveTo: ReturnType<typeof vi.fn>;
        lineTo: ReturnType<typeof vi.fn>;
      };
      return [...trace.moveTo.mock.calls, ...trace.lineTo.mock.calls];
    });
    for (const points of shared) {
      expect(points).toContainEqual(map.project(...next).map((value) => expect.closeTo(value, 8)));
      expect(points).not.toContainEqual(
        map.project(0.08, 0.12).map((value) => expect.closeTo(value, 8)),
      );
    }
    output.flush();
    expect(map.queryRenderedFeatures(map.project(...next), 1)).toHaveLength(4);
  },
);

it.each(['cancel', 'camera', 'style', 'deny'])(
  'drops an obsolete candidate on %s',
  async (action) => {
    const { map, clip, output, hit } = await start(action !== 'deny');
    if (action === 'cancel') map.editing.cancel();
    if (action === 'camera') map.jumpTo({ center: [0.1, 0.1], scale: 40 });
    if (action === 'style') map.setLayerVisibility('edge', false);
    const result = map.editing.finish();
    if (action === 'deny') await expect(result).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    else await result;
    expect(clip).not.toHaveBeenCalled();
    if (action === 'cancel' || action === 'deny')
      expect(map.features.snapshot(hit.feature)).toEqual(hit.snapshot);
    output.flush();
  },
);
