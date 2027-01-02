// @vitest-environment jsdom
import { afterEach, it, expect, vi } from 'vitest';
import { createViewer, type MapInstance } from '../../../src/runtime/presets/viewer';
import { measurePlugin } from '../../../src/runtime/plugins/display/plugin';
import { frameProbe } from './frame-probe';

const active: MapInstance[] = [];
async function open(width = 400, height = 300, pixelRatio = 1) {
  const output = frameProbe(width, height);
  const map = await createViewer({
    container: output.container,
    renderer: 'canvas2d',
    extent: [-4, -3, 4, 3],
    crs: 'EPSG:4326',
    pixelRatio,
    autoResize: false,
  });
  active.push(map);
  const errors = vi.fn(),
    render = vi.fn(),
    move = vi.fn();
  map.on('error', errors);
  map.on('render', render);
  map.on('move', move);
  const { canvas, send } = output.bind(map);
  const { api, calls } = output.contexts.get(canvas)!;
  return { map, errors, render, move, api, calls, canvas, send, ...output };
}
async function add(map: MapInstance) {
  await map.addSource('town', {
    type: 'vector',
    data: {
      type: 'FeatureCollection',
      features: [0, 1].map((id) => ({
        type: 'Feature',
        id,
        properties: { shade: id ? '#110000' : '#222222', name: id ? 'right' : 'left' },
        geometry: { type: 'Point', coordinates: [id, 0] },
      })),
    },
  });
  map.addLayer({
    id: 'point',
    type: 'circle',
    source: 'town',
    paint: { 'circle-radius': 2, 'circle-color': '#4488bb' },
  });
}
afterEach(async () => {
  await Promise.all(active.splice(0).map((m) => m.dispose()));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it.each([1, 1.25, 1.5, 2, 3])(
  'initializes a clear DPR %s output before edits, scales backing storage and releases it before detaching',
  async (ratio) => {
    const { map, canvas, render, api, container, pending, flush } = await open(401, 303, ratio);
    expect(render).not.toHaveBeenCalled();
    expect(api.clearRect).not.toHaveBeenCalled();
    expect(pending.size).toBe(1);
    flush();
    expect([canvas.width, canvas.height]).toEqual([
      Math.round(401 * ratio),
      Math.round(303 * ratio),
    ]);
    expect(api.setTransform).toHaveBeenCalledWith(ratio, 0, 0, ratio, 0, 0);
    expect(api.clearRect).toHaveBeenCalledExactlyOnceWith(0, 0, 401, 303);
    expect(render).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ frame: 1 }));
    const removed = vi.spyOn(canvas, 'remove');

    removed.mockImplementationOnce(() => {
      expect([canvas.width, canvas.height]).toEqual([0, 0]);
      HTMLCanvasElement.prototype.remove.call(canvas);
    });

    map.rendering.requestRender();
    expect(pending.size).toBe(1);
    await map.dispose();
    await map.dispose();
    expect(removed).toHaveBeenCalledOnce();
    expect(pending.size).toBe(0);
    expect(container.childElementCount).toBe(0);
    flush();
    expect(render).toHaveBeenCalledOnce();
  },
);

it.each([1, 5, 100, 1000])(
  'coalesces %i render requests and one reentrant invalidation into consecutive frames',
  async (count) => {
    const { map, pending, step, flush, render, errors } = await open();
    const frames: number[] = [];
    map.on('render', (event) => {
      frames.push(event.frame);
      if (frames.length === 1) map.rendering.requestRender();
    });
    for (let i = 0; i < count; i++) map.rendering.requestRender();
    expect(pending.size).toBe(1);
    expect(map.rendering.stats()).toMatchObject({ frames: 0, pending: 1 });
    step();
    expect(frames).toEqual([1]);
    expect(map.rendering.stats().pending).toBe(1);
    expect(pending.size).toBe(1);
    step();
    flush();
    expect(frames).toEqual([1, 2]);
    expect(render).toHaveBeenCalledTimes(2);
    expect(errors).not.toHaveBeenCalled();
    expect(map.rendering.stats()).toMatchObject({ frames: 2, pending: 0 });
  },
);

it.each([
  [0, 0],
  [0, 400],
  [300, 0],
])('defers a %ix%i hidden frame until real dimensions are available', async (w, h) => {
  const { map, flush, render, canvas, pending, resize } = await open(w, h, 1.5);
  map.setExtent([2, 4, 10, 8]);
  flush();
  expect(render).not.toHaveBeenCalled();
  expect(pending.size).toBe(0);
  resize(600, 300);
  map.resize();
  flush();
  expect(map.getExtent()).toEqual([2, 4, 10, 8]);
  expect(map.getCenter()).toEqual([6, 6]);
  expect([canvas.width, canvas.height]).toEqual([900, 450]);
  expect(render).toHaveBeenCalledOnce();
  map.resize();
  flush();
  expect(render).toHaveBeenCalledTimes(2);
});

it.each([0.05, 0.5, 1, 4, 256])(
  'preserves native projection, scale and geographic center through pan and resize at scale %s',
  async (scale) => {
    const { map, move, flush, resize } = await open();
    map.jumpTo({ center: [17, -2], scale }, 'view-link');
    flush();
    expect(move).toHaveBeenLastCalledWith(expect.objectContaining({ token: 'view-link' }));
    expect(map.getCenter()).toEqual([expect.closeTo(17, 8), expect.closeTo(-2, 8)]);
    const [sx, sy] = map.project(20, 1);
    expect(sx).toBeCloseTo(200 + 3 * scale, 8);
    expect(sy).toBeCloseTo(150 - 3 * scale, 8);
    const [mx, my] = map.unproject(sx, sy);
    expect(mx).toBeCloseTo(20);
    expect(my).toBeCloseTo(1);
    resize(599, 421);
    map.resize();
    flush();
    expect(map.getCenter()).toEqual([expect.closeTo(17, 8), expect.closeTo(-2, 8)]);
    expect(map.getCamera().scale).toBeCloseTo(scale);
    expect(map.project(17, -2)).toEqual([299.5, 210.5]);
    const camera = map.getCamera();
    camera.center[0] = 42;
    expect(map.getCenter()[0]).toBeCloseTo(17, 8);
  },
);

it.each([NaN, 0, -4, Infinity, -Infinity])(
  'refuses scale %s atomically with no scheduled work or stale invalidation',
  async (scale) => {
    const { map, flush, pending, move } = await open();
    flush();
    const before = map.getCamera();
    expect(() => map.jumpTo({ scale, center: [4, 5] })).toThrow();
    expect(map.getCamera()).toEqual(before);
    expect(move).not.toHaveBeenCalled();
    expect(pending.size).toBe(0);
  },
);
it('uses monotonic flight time, cancels overtaken animation and clears both animation and pending content on disposal', async () => {
  const { map, flush, step, pending } = await open();
  flush();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
  const scale = map.getCamera().scale;
  map.flyTo({ center: [8, 6], scale: scale * 4 }, 100);
  expect(pending.size).toBe(1);
  step(150);
  expect(map.getCenter()).toEqual([4, 3]);
  expect(map.getCamera().scale).toBeCloseTo(scale * 2);
  expect(pending.size).toBe(2);
  map.jumpTo({ center: [-2, -3], scale: 4 });
  flush();
  expect(map.getCenter()).toEqual([-2, -3]);
  map.flyTo({ center: [9, 6], scale: 4 }, 100);
  step(200);
  flush();
  expect(map.getCenter()).toEqual([9, 6]);
  map.flyTo({ center: [18, 8], scale: 6 }, 100);
  map.rendering.requestRender();
  expect(pending.size).toBe(2);
  await map.dispose();
  expect(pending.size).toBe(0);
  clock.mockRestore();
});

it('submits latest camera and style once, invalidates stale picks until paint and recovers after a failed draw', async () => {
  const { map, canvas, send, errors, api, step, pending, render, calls } = await open();
  await add(map);
  step();
  const hits = () => map.queryRenderedFeatures(map.project(0, 0));
  expect(hits()[0]).toMatchObject({ feature: { featureId: 0 } });
  const first = api.arc.mock.calls.length;
  for (let i = 0; i < 30; i++) map.jumpTo({ center: [0.01 * i, 0], scale: 50 });
  expect(hits()).toEqual([]);
  map.setPaintProperty('point', 'circle-color', '#11aa33');
  expect(pending.size).toBe(1);
  expect(api.arc.mock.calls).toHaveLength(first);
  const failure = new Error('path rejected');
  api.arc.mockImplementationOnce(() => {
    throw failure;
  });
  step();
  expect(errors).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: failure }));
  expect(api.restore).toHaveBeenCalledTimes(2);
  expect(hits()).toEqual([]);
  expect(render).toHaveBeenCalledOnce();
  map.rendering.requestRender();
  step();
  expect(hits()[0]).toMatchObject({ feature: { featureId: 0 } });
  expect(api.arc).toHaveBeenLastCalledWith(...map.project(1, 0), 2, 0, 2 * Math.PI);
  expect(calls.slice(-2)).toEqual(['#11aa33', '#11aa33']);
  expect(render).toHaveBeenCalledTimes(2);
  expect(pending.size).toBe(0);
  send('pointerdown', 0, 0);
  send('pointermove', 1, 0);
  step();
  expect(map.getCenter()[0]).toBeCloseTo(-0.71);
  send('pointerup', 1, 0);
  expect(pending.size).toBe(1);
  await map.dispose();
  expect(pending.size).toBe(0);
  expect(canvas.isConnected).toBe(false);
});

it('coalesces a sustained gesture and presents the latest style and layer order before the final settle', async () => {
  const { map, canvas, send, flush, step, pending, calls, render } = await open();
  await add(map);
  map.addLayer({
    id: 'over',
    type: 'circle',
    source: 'town',
    paint: { 'circle-color': '#223311', 'circle-radius': 6 },
  });
  flush();
  calls.length = 0;
  render.mockClear();
  const start = vi.fn(),
    stop = vi.fn();
  map.on('interactionstart', start);
  map.on('interactionend', stop);
  send('pointerdown', 0, 0);
  for (let i = 0; i < 25; i++) {
    for (let k = 0; k < 6; k++)
      canvas.dispatchEvent(
        Object.assign(
          new MouseEvent('pointermove', {
            button: 0,
            clientX: 204 + ((i * 6 + k) % 9),
            clientY: 150,
          }),
          { pointerId: 1 },
        ),
      );
    if (i === 4) map.setPaintProperty('over', 'circle-color', '#123456');
    if (i === 8) map.moveLayer('over', 'point');
    if (i === 16) map.setLayerVisibility('point', false);
    expect(pending.size).toBe(1);
    step();
    expect(calls.splice(0)).toEqual(
      i < 4
        ? ['#4488bb', '#4488bb', '#223311', '#223311']
        : i < 8
          ? ['#4488bb', '#4488bb', '#123456', '#123456']
          : i < 16
            ? ['#123456', '#123456', '#4488bb', '#4488bb']
            : ['#123456', '#123456'],
    );
  }
  expect(start).toHaveBeenCalledOnce();
  expect(stop).not.toHaveBeenCalled();
  expect(render).toHaveBeenCalledTimes(25);
  send('pointerup', 0.02, 0.01);
  expect(stop).toHaveBeenCalledOnce();
  send('pointerdown', 0, 0);
  send('pointermove', 0.2, 0.01);
  step();
  expect(calls.splice(0)).toEqual(['#123456', '#123456']);
  send('pointerup', 0.02, 0.01);
  flush();
  expect(pending.size).toBe(0);
  expect(render).toHaveBeenCalledTimes(27);
  expect(stop).toHaveBeenCalledTimes(2);
});

it.each([1, 1.5, 2])(
  'routes ruler text to its own transient overlay at DPR %s and releases the backing store',
  async (pixelRatio) => {
    const { map, flush, send, canvas, contexts } = await open(400, 300, pixelRatio);
    const plugin = map.use(measurePlugin);
    await plugin.ready;
    flush();
    map.tools.activate('measure-distance');
    map.measure.add([0, 0]);
    map.measure.add([1, 0]);
    flush();
    const record = Array.from(contexts.entries()).find(
      ([node, context]) => node !== canvas && context.api.fillText.mock.calls.length,
    )!;
    const [label, { api }] = record;
    const [x, y] = map.project(1, 0);
    expect(api.arc).toHaveBeenCalledTimes(2);
    expect(api.strokeText).toHaveBeenCalledWith(
      expect.stringMatching(/111[,\s]?319[.,]49 m$/),
      x + 7,
      y - 7,
    );
    expect(api.fillText.mock.calls[0]).toEqual(api.strokeText.mock.calls[0]);
    expect(api.stroke.mock.invocationCallOrder[0]).toBeLessThan(
      api.fillText.mock.invocationCallOrder[0],
    );
    expect(api.setTransform).toHaveBeenLastCalledWith(pixelRatio, 0, 0, pixelRatio, 0, 0);
    send('pointermove', 1, 1);
    flush();
    expect(api.lineTo).toHaveBeenCalledWith(...map.project(1, 1));
    expect(api.fillText).toHaveBeenCalledTimes(2);
    expect(map.measure.get().coordinates).toEqual([
      [0, 0],
      [1, 0],
    ]);
    map.tools.activate('measure-area');
    flush();
    expect(map.measure.get().coordinates).toEqual([]);
    for (const xy of [
      [0, 0],
      [1, 0],
      [1, 1],
    ] as const)
      map.measure.add([...xy]);
    map.measure.finish();
    flush();
    expect(api.fill).toHaveBeenCalledWith('evenodd');
    expect(api.fillText).toHaveBeenLastCalledWith(
      expect.stringMatching(/m²$/),
      x + 7,
      map.project(1, 1)[1] - 7,
    );
    map.tools.cancel();
    flush();
    expect(api.clearRect).toHaveBeenCalled();
    const n = api.fillText.mock.calls.length;
    map.jumpTo({ center: [3, 5], scale: 5 });
    flush();
    expect(api.fillText).toHaveBeenCalledTimes(n);
    await plugin.dispose();
    expect(label.isConnected).toBe(false);
    expect(label.width).toBe(0);
    expect(label.height).toBe(0);
  },
);
