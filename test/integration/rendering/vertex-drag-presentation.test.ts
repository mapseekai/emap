// @vitest-environment jsdom
import { afterEach, it, expect, vi } from 'vitest';
import { createEditor } from '../../../src/runtime/presets/editor';
import { frameProbe } from './frame-probe';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});
async function editor() {
  const output = frameProbe();
  const map = await createEditor({
    container: output.container,
    renderer: 'canvas2d',
    autoResize: false,
    pixelRatio: 1.5,
    crs: 'EPSG:4326',
    extent: [-4, -3, 4, 3],
  });
  const errors = vi.fn();
  map.on('error', errors);
  await map.addSource('land', {
    type: 'vector',
    data: {
      type: 'FeatureCollection',
      features: [-2, 0].map((x, id) => ({
        type: 'Feature',
        id,
        properties: { name: id ? 'east' : 'west' },
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [x, -1],
              [x + 2, -1],
              [x + 2, 1],
              [x, 1],
              [x, -1],
            ],
          ],
        },
      })),
    },
  });
  map.addLayer({
    source: 'land',
    type: 'fill',
    id: 'parcels',
    paint: {
      'fill-color': '#4488bb',
      'fill-opacity': 0.55,
      'line-color': '#101010',
      'line-width': 2,
    },
  });
  await map.addSource('upper', {
    type: 'vector',
    data: {
      type: 'LineString',
      coordinates: [
        [-3, 2],
        [3, 2],
      ],
    },
  });
  map.addLayer({
    id: 'over',
    source: 'upper',
    type: 'line',
    paint: { 'line-width': 12, 'line-opacity': 0.5, 'line-color': '#aa1188' },
  });
  const target = { sourceId: 'land', dataLayerId: map.getSource('land')!.getLayers()[0].id };
  await map.history.clear();
  map.editing.setTarget(target);
  map.tools.activate('vertex');
  const { canvas, send, held } = output.bind(map);
  const { api, calls } = output.contexts.get(canvas)!;
  const read = () =>
    map.features
      .page(target, { limit: 2, geometry: true })
      .items.map(({ feature, geometry, properties }) => ({ feature, geometry, properties }));
  output.flush();
  expect(errors).not.toHaveBeenCalled();
  expect(calls).toEqual(['#4488bb', '#101010', '#4488bb', '#101010', '#aa1188']);
  expect(api.fill).toHaveBeenCalledTimes(2);
  expect(api.stroke).toHaveBeenCalledTimes(3);
  expect(api.setTransform).toHaveBeenLastCalledWith(1.5, 0, 0, 1.5, 0, 0);
  calls.length = 0;
  const overlay = () =>
    [...output.contexts.entries()].find(
      ([node, ctx]) => node !== canvas && ctx.api.arc.mock.calls.length > 0,
    );
  return { map, output, read, canvas, send, held, api, calls, errors, overlay, target };
}
it('clears the committed preview once and schedules no empty overlay frame after publication', async () => {
  const { map, output, canvas, overlay } = await editor();
  try {
    const hit = map.editing.nearestVertex(map.project(0, 1))!;
    await map.editing.beginVertex(hit);
    map.editing.preview([0.5, 0.5]);
    output.flush();
    const [, brush] = overlay()!;
    const layers = [...output.contexts].filter(([node]) => node !== canvas);
    for (const [, { api }] of layers) api.clearRect.mockClear();
    await expect(map.editing.finish()).resolves.toMatchObject({ changed: true });
    expect(brush.api.clearRect).toHaveBeenCalledOnce();
    output.step();
    expect(output.pending.size).toBe(0);
    for (const [, state] of layers)
      expect(state.api.clearRect).toHaveBeenCalledTimes(state === brush ? 1 : 0);
    output.resize(501, 333);
    map.resize();
    output.flush();
    for (const [node] of layers) expect([node.width, node.height]).toEqual([752, 500]);
    await map.editing.beginVertex(map.editing.nearestVertex(map.project(0.5, 0.5))!);
    output.flush();
    const paints = brush.api.arc.mock.calls.length;
    map.rendering.requestRender();
    output.flush();
    expect(brush.api.arc.mock.calls.length).toBeGreaterThan(paints);
  } finally {
    await map.dispose();
  }
});

it('replaces both transparent fills and masks the old shared edge only on the initiating surface', async () => {
  const { map, output, read, canvas, calls, overlay, errors } = await editor();
  try {
    const before = read();
    const hit = map.editing.nearestVertex(map.project(0, 1))!;
    await map.editing.beginVertex(hit);
    vi.stubGlobal(
      'Path2D',
      class {
        lineTo = vi.fn();
        moveTo = vi.fn();
        closePath = vi.fn();
        rect = vi.fn();
      },
    );
    const clips = vi.fn();
    for (const [node, brush] of output.contexts)
      if (node !== canvas) Object.assign(brush.api, { clip: clips });
    map.editing.preview([0.5, 0.5]);
    output.flush();
    const [, brush] = overlay()!;
    expect(brush.calls.slice(0, 4)).toEqual(['#4488bb', '#101010', '#4488bb', '#101010']);
    expect(clips).toHaveBeenCalledOnce();
    expect(canvas.style.clipPath).toContain('evenodd');
    const [, , width, height] = brush.api.rect.mock.calls[0];
    expect(width * height).toBeLessThan(400 * 300);
    expect(calls).toEqual([]);
    expect(read()).toEqual(before);
    map.editing.preview([0, 1]);
    output.flush();
    expect(canvas.style.clipPath).toBe('');
    map.editing.preview([-0.5, 0.5]);
    output.flush();
    expect(canvas.style.clipPath).toContain('evenodd');
    map.editing.cancel();
    expect(canvas.style.clipPath).toBe('');
    expect(read()).toEqual(before);
    expect(errors).not.toHaveBeenCalled();
  } finally {
    await map.dispose();
  }
});

it.each([
  'preview',
  'off-center',
  'release only',
  'return',
  'repeated',
  'stationary',
  'cancel',
] as const)(
  'preserves a complete stacked frame across shared-vertex %s and replay',
  async (kind) => {
    const { map, output, read, canvas, send, held, api, calls, errors, overlay } = await editor();
    try {
      const before = read();
      const hit = map.editing.nearestVertex(map.project(0, 1))!;
      expect(map.topology.inspect(hit.vertex).owners).toHaveLength(2);
      const pressed = kind === 'off-center' ? 0.04 : 0;
      send('pointermove', pressed, 1);
      send('pointerdown', pressed, 1);
      expect(held.has(1)).toBe(true);
      if (kind !== 'stationary' && kind !== 'release only') {
        send('pointermove', 0.2, 0.8);
        send('pointermove', 0.5, 0.5);
        if (kind === 'return' || kind === 'repeated') send('pointermove', 0, 1);
        if (kind === 'repeated') send('pointermove', 0.5, 0.5);
        await vi.waitFor(() => {
          output.flush();
          expect(overlay()).toBeDefined();
        });
        const [preview, brush] = overlay()!;
        expect(preview).not.toBe(canvas);
        expect([preview.width, preview.height]).toEqual([600, 450]);
        expect(brush.api.setTransform).toHaveBeenCalledWith(1.5, 0, 0, 1.5, 0, 0);
        const target = kind === 'return' ? map.project(0, 1) : map.project(0.5, 0.5);
        expect(brush.api.arc).toHaveBeenCalledWith(...target, 5, 0, Math.PI * 2);
        expect(
          [...brush.api.moveTo.mock.calls, ...brush.api.lineTo.mock.calls].filter(
            ([x, y]) => x === target[0] && y === target[1],
          ).length,
        ).toBeGreaterThanOrEqual(2);
        expect(brush.api.stroke).toHaveBeenCalledTimes(3);
        expect(brush.api.strokeStyle).toBe('black');
        expect(brush.calls).toContain('#ea580c');
        expect(read()).toEqual(before);
        expect(map.canUndo()).toBe(false);
        expect(map.editing.previewing).toBe(true);
        expect(calls).toEqual([]);
      }
      if (kind === 'cancel') canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      const reset = kind === 'stationary' || kind === 'return' || kind === 'cancel';
      send('pointerup', reset ? 0 : 0.5, reset ? 1 : 0.5);
      expect(held.size).toBe(0);
      await vi.waitFor(() => expect(map.editing.previewing).toBe(false));
      expect(canvas.style.clipPath).toBe('');
      output.flush();
      expect(errors).not.toHaveBeenCalled();
      if (reset) {
        expect(read()).toEqual(before);
        expect(map.canUndo()).toBe(false);
        expect(calls).toEqual([]);
        return;
      }
      expect(map.canUndo()).toBe(true);
      const after = read();
      expect(
        map.topology.inspect(map.editing.nearestVertex(map.project(0.5, 0.5))!.vertex).owners,
      ).toHaveLength(2);
      for (let i = 0; i < 2; i++) {
        expect(after[i].feature).toEqual(before[i].feature);
        expect(after[i].properties).toEqual(before[i].properties);
        expect(after[i].geometry).not.toEqual(before[i].geometry);
      }
      const verify = (x: number, y: number) => {
        output.flush();
        expect(calls.splice(0)).toEqual(['#4488bb', '#101010', '#4488bb', '#101010', '#aa1188']);
        const paths = [...api.moveTo.mock.calls.slice(-3), ...api.lineTo.mock.calls.slice(-9)];
        const [u, v] = map.project(x, y);
        expect(paths.filter(([px, py]) => px === u && py === v).length).toBeGreaterThanOrEqual(2);
        expect(map.queryRenderedFeatures(map.project(-1, 0))[0]).toMatchObject({
          layer: { layerId: 'parcels' },
        });
        expect(map.queryRenderedFeatures(map.project(0, 2))[0]).toMatchObject({
          layer: { layerId: 'over' },
        });
      };
      verify(0.5, 0.5);
      expect(await map.undoAsync()).toBe(true);
      expect(read()).toEqual(before);
      verify(0, 1);
      expect(map.canUndo()).toBe(false);
      expect(await map.redoAsync()).toBe(true);
      expect(read()).toEqual(after);
      verify(0.5, 0.5);
    } finally {
      await map.dispose();
    }
    expect(output.pending.size).toBe(0);
    expect(canvas.width).toBe(0);
  },
);
it('follows a fractional-DPR resize during a live drag and tears down both backing stores with a pending overlay', async () => {
  const { map, output, send, canvas, overlay } = await editor();
  try {
    send('pointerdown', 0, 1);
    send('pointermove', 0.5, 0.5);
    await vi.waitFor(() => {
      output.flush();
      expect(overlay()).toBeDefined();
    });
    const [layer, brush] = overlay()!;
    output.resize(501, 333);
    map.resize();
    output.flush();
    expect([layer.width, layer.height]).toEqual([752, 500]);
    expect(brush.api.arc).toHaveBeenLastCalledWith(...map.project(0.5, 0.5), 5, 0, Math.PI * 2);
    send('pointermove', 0.4, 0.5);
    expect(output.pending.size).toBeGreaterThan(0);
    await map.dispose();
    expect([canvas.width, canvas.height, layer.width, layer.height]).toEqual([0, 0, 0, 0]);
    expect(layer.isConnected).toBe(false);
    expect(output.pending.size).toBe(0);
  } finally {
    await map.dispose();
  }
});
