// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { hits, host, layer, locations, mount, nextFrame } from './display-host';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function scene() {
  const root = host();
  const map = await mount({ container: root.container, pixelRatio: 2 }, true);
  const { target, ref } = await locations(map);
  map.addLayer(layer()).jumpTo({ center: [0, 0], scale: 10 });
  await nextFrame(map);
  await map.history.clear();
  const frames = vi.fn(),
    errors = vi.fn();
  map.on('render', frames);
  map.on('error', errors);
  vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  const step = () => vi.advanceTimersToNextFrame();
  return { map, root, step, ref, target, frames, errors };
}

it('coalesces invalidations at a frame boundary and honors a new redraw requested within a render listener', async () => {
  const { map, step, frames, errors } = await scene();
  const before = map.rendering.stats();
  map.once('render', () => {
    map.rendering.requestRender();
    map.rendering.requestRender();
  });
  for (let i = 0; i < 50; i++) map.rendering.requestRender();
  expect(frames).not.toHaveBeenCalled();
  step();
  expect(frames).toHaveBeenCalledOnce();
  expect(map.rendering.stats().frames).toBe(before.frames + 1);
  step();
  expect(frames).toHaveBeenCalledTimes(2);
  expect(frames.mock.calls[1][0].frame).toEqual(frames.mock.calls[0][0].frame + 1);
  step();
  expect(frames).toHaveBeenCalledTimes(2);
  expect(errors).not.toHaveBeenCalled();
});

it('publishes a single consistent combination of the latest camera, data and filter after a rapid navigation burst', async () => {
  const { map, step, frames, ref, errors } = await scene();
  expect(hits(map)).toMatchObject([{ ref: ref('c') }]);
  for (let i = 1; i <= 20; i++) map.jumpTo({ center: [i, 0], scale: 5 + i });
  map.setFilter('dots', ['>=', ['get', 'population'], 8]);
  await map.attributes.update(ref('b'), { population: 0 });
  expect(hits(map, 12, 0)).toEqual([]);
  step();
  expect(frames).toHaveBeenCalledOnce();
  expect(hits(map, 12, 0)).toEqual([]);
  expect(map.getCenter()[0]).toBeCloseTo(20);
  expect(map.getCenter()[1]).toBeCloseTo(0);
  expect(map.getCamera().scale).toBe(25);
  map.jumpTo({ center: [-12, 0], scale: 25 });
  expect(hits(map, -12, 0)).toEqual([]);
  step();
  expect(hits(map, -12, 0)).toMatchObject([{ ref: ref('a') }]);
  expect(errors).not.toHaveBeenCalled();
});

it.each(['replace', 'remove', 'hide'] as const)(
  'drops stale hit candidates when the pending layer action is %s',
  async (action) => {
    const { map, step, frames, ref } = await scene();
    expect(hits(map, -12, 0)).toHaveLength(1);
    map.rendering.requestRender();
    if (action === 'remove') map.removeLayer('dots');
    else if (action === 'hide') map.setLayerVisibility('dots', false);
    else map.setFilter('dots', ['==', ['get', 'name'], 'middle']);
    expect(hits(map, -12, 0)).toEqual([]);
    step();
    expect(hits(map, -12, 0)).toEqual([]);
    expect(hits(map)).toEqual(action === 'replace' ? [{ id: 'dots', ref: ref('c') }] : []);
    expect(frames).toHaveBeenCalledOnce();
  },
);

it.each(['undo', 'redo', 'commit'] as const)(
  'invalidates both old and prospective geometry during %s and paints hits only for the winning revision',
  async (mode) => {
    const { map, step, ref, target, frames } = await scene();
    const shift = () =>
      map.mutation.apply({
        base: [map.features.snapshot(target)],
        changes: [{ type: 'feature.translate', target, ids: ['c'], delta: [4, 0] }],
      });
    if (mode !== 'commit') {
      await shift();
      step();
    }
    if (mode === 'redo') {
      await map.undoAsync();
      step();
    }
    frames.mockClear();
    if (mode === 'undo') await map.undoAsync();
    else if (mode === 'redo') await map.redoAsync();
    else await shift();
    expect(hits(map)).toEqual([]);
    expect(hits(map, 4, 0)).toEqual([]);
    step();
    const x = mode === 'undo' ? 0 : 4;
    expect(hits(map, x, 0)).toEqual([{ id: 'dots', ref: ref('c') }]);
    expect(hits(map, 4 - x, 0)).toEqual([]);
    expect(frames).toHaveBeenCalledOnce();
  },
);

it.each(['highlight', 'selection'] as const)(
  'coalesces %s display work without repainting vector data and resizes the overlay in device pixels',
  async (kind) => {
    const { map, step, root, ref, frames, errors } = await scene();
    const service = map[kind];
    const before = map.rendering.stats().frames;
    const count = root.container.querySelectorAll('canvas').length;
    service.set([ref('b')]);
    const overlay = root.container.querySelectorAll('canvas')[count];
    expect(overlay).toBeDefined();
    const context = overlay.getContext('2d')!;
    const arcs = vi.spyOn(context, 'arc').mockClear();
    for (let i = 0; i < 6; i++) service.set([ref(i % 2 ? 'a' : 'b')]);
    if (kind === 'highlight') map.highlight.setStyle({ radius: 9, stroke: '#123456' });
    expect(arcs).not.toHaveBeenCalled();
    step();
    expect(frames).not.toHaveBeenCalled();
    expect(map.rendering.stats().frames).toEqual(before);
    expect(arcs).toHaveBeenCalledOnce();
    expect(arcs.mock.calls[0].slice(0, 2)).toEqual(map.project(-12, 0));
    if (kind === 'highlight') expect(arcs.mock.calls[0][2]).toBe(9);
    expect([overlay.width, overlay.height]).toEqual([800, 400]);
    root.measure(500, 250);
    map.resize();
    step();
    step();
    expect([overlay.width, overlay.height]).toEqual([1000, 500]);
    expect(arcs.mock.calls.at(-1)?.slice(0, 2)).toEqual(map.project(-12, 0));
    service.clear();
    expect(overlay.isConnected).toBe(false);
    expect([overlay.width, overlay.height]).toEqual([0, 0]);
    expect(errors).not.toHaveBeenCalled();
  },
);

it('reports an overlay exception once with its original identity and recovers without replacing the base canvas', async () => {
  const { map, step, root, ref, frames, errors } = await scene();
  map.highlight.set([ref('a')]);
  const canvas = root.container.querySelectorAll('canvas');
  const context = canvas[canvas.length - 1].getContext('2d')!;
  const failure = new Error('paint failed');
  const draw = vi
    .spyOn(context, 'arc')
    .mockClear()
    .mockImplementationOnce(() => {
      throw failure;
    });
  const restore = vi.spyOn(context, 'restore');
  step();
  expect(errors).toHaveBeenCalledOnce();
  expect(errors.mock.calls[0][0].error).toBe(failure);
  expect(restore).toHaveBeenCalled();
  map.highlight.set([ref('b')]);
  step();
  expect(draw).toHaveBeenCalledTimes(2);
  expect(frames).not.toHaveBeenCalled();
  expect(errors).toHaveBeenCalledOnce();
  expect(root.container.querySelector('canvas')).toBe(canvas[0]);
});

it('cancels both canvas submissions when disposing with pending overlays and view changes', async () => {
  const { map, step, root, ref, frames, errors } = await scene();
  map.highlight.set([ref('a')]);
  map.selection.set([ref('b')]);
  const canvases = [...root.container.querySelectorAll('canvas')];
  map.jumpTo({ center: [1, 2], scale: 8 });
  map.rendering.requestRender();
  await map.dispose();
  step();
  step();
  expect(frames).not.toHaveBeenCalled();
  expect(errors).not.toHaveBeenCalled();
  expect(canvases.every((node) => !node.isConnected)).toBe(true);
  expect(root.container.querySelectorAll('canvas')).toHaveLength(0);
});

it('returns to stable current hit order after reusing and then rebuilding a large source index', async () => {
  const map = await mount({}, true);
  const features = Array.from({ length: 2001 }, (_, i) => ({
    type: 'Feature',
    id: i,
    properties: { rank: i },
    geometry: { type: 'Point', coordinates: [(i - 1000) / 10, 0] },
  }));
  await map.addSource('grid', { type: 'vector', data: { type: 'FeatureCollection', features } });
  const target = { sourceId: 'grid', dataLayerId: map.getSource('grid')!.getLayers()[0].id };
  map.addLayer(layer('grid-layer', 'grid')).jumpTo({ center: [0, 0], scale: 140 });
  await nextFrame(map);
  const feature = { ...target, featureId: 1000 };
  expect(hits(map)).toEqual([{ id: 'grid-layer', ref: feature }]);
  expect(hits(map, 0, 0.5)).toEqual([]);
  for (let i = 0; i < 3; i++) {
    const x = [-60, 30, 90][i];
    map.jumpTo({ center: [x, 0], scale: 140 });
    await nextFrame(map);
    expect(hits(map, x, 0)[0].ref.featureId).toBe(1000 + x * 10);
  }
  map.jumpTo({ center: [0, 0], scale: 140 });
  await map.mutation.apply({
    base: [map.features.snapshot(target)],
    changes: [
      {
        type: 'feature.replace',
        target: feature,
        geometry: { type: 'Point', coordinates: [0, 0.5] },
      },
    ],
  });
  expect(hits(map)).toEqual([]);
  await nextFrame(map);
  expect(hits(map)).toEqual([]);
  expect(hits(map, 0, 0.5)).toEqual([{ id: 'grid-layer', ref: feature }]);
  expect(map.features.describe(target).count).toBe(2001);
});

it.each(['cancel', 'commit', 'conflict', 'unmount'] as const)(
  'keeps dozens of vertex previews off the base canvas and discards queued work on %s',
  async (mode) => {
    const { map, root, step, ref, target, frames, errors } = await scene();
    map.editing.setTarget(target);
    map.tools.activate('vertex');
    const point = map.editing.nearestVertex(map.project(-12, 0));
    if (!point) throw new Error('Missing editable vertex');
    const revision = map.features.snapshot(target);
    await map.editing.beginVertex(point);
    const canvas = root.container.querySelectorAll('canvas');
    const overlay = canvas[canvas.length - 1];
    const arc = vi.spyOn(overlay.getContext('2d')!, 'arc').mockClear();
    for (let i = 0; i < 100; i++) map.editing.preview([-10 + i / 10, 1]);
    step();
    expect(map.features.snapshot(target)).toEqual(revision);
    expect(map.features.bounds(ref('a'))).toEqual([-12, 0, -12, 0]);
    expect(frames).not.toHaveBeenCalled();
    expect(arc).toHaveBeenCalledOnce();
    const [x, y] = map.project(-0.1, 1);
    expect(arc).toHaveBeenCalledWith(expect.closeTo(x), expect.closeTo(y), 5, 0, Math.PI * 2);
    arc.mockClear();
    map.editing.preview([4, 2]);
    if (mode === 'unmount') {
      await map.dispose();
      step();
      expect(arc).not.toHaveBeenCalled();
      expect(overlay.isConnected).toBe(false);
      return;
    }
    if (mode === 'cancel') map.editing.cancel();
    if (mode === 'commit') await map.editing.finish();
    if (mode === 'conflict') await map.attributes.update(ref('b'), { name: 'remote' });
    step();
    step();
    expect(map.editing.previewing).toBe(false);
    expect(frames).toHaveBeenCalledTimes(mode === 'cancel' ? 0 : 1);
    expect(map.features.bounds(ref('a'))).toEqual(
      mode === 'commit' ? [4, 2, 4, 2] : [-12, 0, -12, 0],
    );
    expect(map.canUndo()).toBe(mode !== 'cancel');
    expect(errors).not.toHaveBeenCalled();
    if (mode === 'commit') {
      expect(hits(map, 4, 2)).toMatchObject([{ ref: ref('a') }]);
      await map.undoAsync();
      step();
      expect(hits(map, -12, 0)).toMatchObject([{ ref: ref('a') }]);
    }
  },
);

it.each(['record', 'expression'] as const)(
  'classifies and bakes fills from %s values while retaining exact null handling and one reversible commit',
  async (style) => {
    const { map, step, target, ref, root, errors } = await scene();
    const ctx = root.container.querySelector('canvas')!.getContext('2d')!;
    const colors: unknown[] = [];
    vi.spyOn(ctx, 'fill').mockImplementation(() => {
      colors.push(ctx.fillStyle);
    });
    await map.mutation.apply({
      base: [map.features.snapshot(target)],
      changes: [
        { type: 'field.add', target, field: { name: 'fill', type: 'string', nullable: true } },
        {
          type: 'attribute.column',
          target,
          field: 'fill',
          ids: ['b', 'a', 'c'],
          values: ['#ff0055', '#0055ff', null],
        },
      ],
    });
    map.applyStyle('dots', {
      ...layer(),
      styleSource: style === 'record' ? 'mapshaper' : undefined,
      paint: {
        'circle-radius': 5,
        'circle-color': style === 'record' ? '#112233' : ['get', 'fill'],
      },
    });
    step();
    expect(colors).toEqual(
      expect.arrayContaining(['#ff0055', '#0055ff', style === 'record' ? '#112233' : '#4299db']),
    );
    expect(map.getProperties(ref('c')).fill).toBeNull();
    expect(errors).not.toHaveBeenCalled();
    colors.length = 0;
    await map.undoAsync();
    step();
    expect(map.getProperties(ref('b'))).not.toHaveProperty('fill');
    expect(colors).not.toContain('#ff0055');
    await map.redoAsync();
    step();
    expect(colors).toContain('#ff0055');
  },
);

it('restores the last valid display on a redraw after a data painter failure and keeps failed picks unavailable', async () => {
  const { map, step, root, ref, frames, errors } = await scene();
  const failed = new Error('paint stalled');
  const ctx = root.container.querySelector('canvas')!.getContext('2d')!;
  vi.spyOn(ctx, 'fill').mockImplementationOnce(() => {
    throw failed;
  });
  map.rendering.requestRender();
  step();
  expect(frames).not.toHaveBeenCalled();
  expect(errors).toHaveBeenCalledOnce();
  expect(errors.mock.calls[0][0].error).toBe(failed);
  expect(hits(map)).toEqual([]);
  map.rendering.requestRender();
  step();
  expect(frames).toHaveBeenCalledOnce();
  expect(hits(map)[0]?.ref).toEqual(ref('c'));
  expect(errors).toHaveBeenCalledOnce();
});
