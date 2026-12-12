import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CanvasRenderService } from './render';
import { FilterResolver } from '../../map/filter-resolver';
import { AffineTransform } from '../../../domain/geo/transform';
import { RenderScheduler } from '../../rendering/render-scheduler';
import { VertexDragRegion } from '../../rendering/vertex-drag-region';
import type { BoundLabelManager } from '../../rendering/labels/manager';
import type { GlyphStore } from '../../../integrations/glyphs/glyph-store';

it('queues the latest native vertex target until the current frame completes', () => {
  vi.stubGlobal('requestAnimationFrame', () => 1);
  const render = new CanvasRenderService({
    document: { _removed: false },
    view: { _viewport: {} },
    signal: new AbortController().signal,
  } as never);
  const clearGeometryCache = vi.fn();
  const painter = {
    backend: 'webgl2',
    retainedVectorChunks: true,
    frameComplete: false,
    clearGeometryCache,
  };
  render._painter = painter as never;
  render.render = vi.fn();
  render._renderEditOverlay = () => {
    render._overlayPending = false;
  };
  const region = new VertexDragRegion();
  region.native = true;
  const arcs = { size: () => 0, getArcIter: () => ({ x: 0, y: 0, hasNext: () => false }) };
  region.include('edit', arcs, [0], [1, 2], true);

  try {
    expect(render.previewVertexDrag(region)).toBe(true);
    expect(region.deferMoves).toBe(true);
    render._doRender();
    expect(render.render).toHaveBeenCalledOnce();
    const first = vi.fn();
    const latest = vi.fn();
    region.queueMove(arcs, 0, first);
    render.previewVertexDrag(region);
    region.queueMove(arcs, 0, latest);
    render.previewVertexDrag(region);
    render._doRender();
    expect(render.render).toHaveBeenCalledOnce();
    expect(latest).not.toHaveBeenCalled();

    painter.frameComplete = true;
    Reflect.apply(Reflect.get(render, '_flushNativeDrag'), render, []);
    render._doRender();
    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledOnce();
    expect(render.render).toHaveBeenCalledTimes(2);
    expect(clearGeometryCache).not.toHaveBeenCalled();

    const abandoned = vi.fn();
    region.queueMove(arcs, 0, abandoned);
    render.previewVertexDrag(region);
    region.phase = 'committed';
    render._doRender();
    expect(abandoned).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('draws geometry on the first frame, then paints a ready PBF label without another fetch', async () => {
  let paint!: FrameRequestCallback;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    paint = callback;
    return 1;
  });
  vi.stubGlobal('window', { devicePixelRatio: 1 });
  const pixels = { clearRect() {}, fillRect() {}, getImageData: () => ({ data: [0, 0, 0, 255] }) };
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => pixels }) });
  const data = readFileSync(
    new URL('../../../../test/fixtures/glyphs/NotoCJK/0-255.pbf', import.meta.url),
  );
  const fetchRange = vi.fn(async () => new Response(new Uint8Array(data)));
  vi.stubGlobal('fetch', fetchRange);
  const layer = {
    geometry_type: 'point',
    shapes: [[[50, 50]]],
    data: { getRecordAt: () => ({ name: 'Room' }) },
  };
  const dataset = { layers: [layer] };
  const render = new CanvasRenderService({
    glyphs: 'https://example.test/{fontstack}/{range}.pbf',
    events: { fire: vi.fn() },
    signal: new AbortController().signal,
    document: {
      _sources: new Map([['rooms', { getDataset: () => dataset }]]),
      layers: { resolve: () => layer },
    },
    layers: {
      _getEffectiveLayers: () => [
        { id: 'rooms', source: 'rooms', type: 'circle', label: { field: 'name' } },
      ],
    },
    view: {
      _viewport: {
        transform: new AffineTransform(1, -1, 0, 100),
        width: 100,
        height: 100,
        getMapScale: () => 1,
      },
    },
  } as never);
  const draw = vi.fn();
  render._painter = { drawLabels: draw } as never;
  render.render = () => Reflect.get(render, '_renderBoundLabels').call(render);
  try {
    render._scheduleRender();
    render._scheduleRender();
    paint(0);
    expect(draw.mock.calls[0][0].labels).toEqual([]);
    const manager = Reflect.get(render, '_labels') as BoundLabelManager | null;
    expect(manager).not.toBeNull();
    await manager!.settled();
    paint(16);
    expect(draw.mock.calls.at(-1)![0].labels.map((l: { text: string }) => l.text)).toEqual([
      'Room',
    ]);
    expect(fetchRange).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([
  { action: 'retains', previousUrl: undefined, resets: 0 },
  {
    action: 'restores',
    previousUrl: 'https://style.example.test/{fontstack}/{range}.pbf',
    resets: 1,
  },
])('$action map glyphs when the active style uses a MapLibre protocol', async ({
  previousUrl,
  resets,
}) => {
  const mapUrl = 'https://map.example.test/{fontstack}/{range}.pbf';
  const signal = new AbortController().signal;
  const fire = vi.fn();
  const render = new CanvasRenderService({ glyphs: mapUrl, signal, events: { fire } } as never);
  const schedule = vi.spyOn(render, '_scheduleRender').mockImplementation(() => {});
  const clearLabels = vi.fn();
  render._painter = { clearLabels } as never;
  const glyphs: GlyphStore = Reflect.get(render, '_glyphs');
  const fontStack = ['Noto'];
  const data = readFileSync(
    new URL('../../../../test/fixtures/glyphs/NotoCJK/0-255.pbf', import.meta.url),
  );
  const fetchRange = vi.fn(async () => new Response(new Uint8Array(data)));
  vi.stubGlobal('fetch', fetchRange);

  try {
    if (previousUrl) render.setStyleGlyphs({ url: previousUrl });
    await glyphs.load(fontStack, 65, signal);
    const generation = glyphs.generation;
    schedule.mockClear();
    clearLabels.mockClear();

    render.setStyleGlyphs({ url: 'fontcache://styles/{fontstack}/{range}.pbf' });

    expect(fire).toHaveBeenCalledExactlyOnceWith('error', {
      error: expect.objectContaining({
        message: 'Glyphs URL must be absolute HTTP(S) without embedded credentials',
      }),
    });
    await glyphs.load(fontStack, 65, signal);
    expect(glyphs.get(fontStack, 65)).toMatchObject({ id: 65 });
    expect(fetchRange).toHaveBeenCalledTimes(resets + 1);
    expect(fetchRange).toHaveBeenLastCalledWith(
      'https://map.example.test/Noto/0-255.pbf',
      expect.anything(),
    );
    expect(glyphs.generation).toBe(generation + resets);
    expect(clearLabels).toHaveBeenCalledTimes(resets);
    expect(schedule).toHaveBeenCalledTimes(resets);
  } finally {
    render.dispose();
    vi.unstubAllGlobals();
  }
});

describe('map canvas teardown', () => {
  it('releases backing pixel storage before detaching canvases, even if handles remain reachable', () => {
    const render = new CanvasRenderService({} as never);
    const main = { width: 1920, height: 1080, remove: vi.fn() };
    const overlay = { width: 1920, height: 1080, remove: vi.fn() };
    Reflect.set(render, '_canvas', main);
    Reflect.set(render, '_overlayCanvas', overlay);
    render.dispose();
    expect([main.width, main.height, overlay.width, overlay.height]).toEqual([0, 0, 0, 0]);
    expect(main.remove).toHaveBeenCalledOnce();
    expect(overlay.remove).toHaveBeenCalledOnce();
  });
});

describe('navigation snapshots during a continuous gesture', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function fixture() {
    vi.useFakeTimers();
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      setTimeout(() => cb(performance.now()), 16),
    );
    vi.stubGlobal('cancelAnimationFrame', clearTimeout);
    const view = { transform: new AffineTransform(1, -1, 0, 0) };
    const render = new CanvasRenderService({
      view: { _viewport: view },
      document: { _removed: false },
      signal: new AbortController().signal,
      events: { fire: vi.fn() },
    } as never);
    const style = { transform: '', transformOrigin: '' };
    render._canvas = { width: 800, height: 600, style, remove() {} } as never;
    Reflect.set(render, '_paintedTransform', { mx: 1, my: -1, bx: 0, by: 0 });
    let cost = 100;
    let redraws = 0;
    let replays = 0;
    render._painter = {
      pollNavigationFrameMs() {
        return cost;
      },
      renderNavigation() {
        replays++;
        return true;
      },
    } as never;
    render._renderImpl = () => {
      redraws++;
      cost = 5;
    };
    render._renderEditOverlay = () => {};
    render._scheduler = new RenderScheduler({
      fullRedraw: () => render._renderFull(),
      requestRedraw: () => render._scheduleRender('redraw', undefined, true),
      fastNav: (delta) => render._applyFastTransform(delta),
      preferFastNav: () => true,
      getSnapshot: () => render._captureRenderSnapshot(),
    });
    render._scheduler.recordFrame(5, render._captureRenderSnapshot());
    render.beginNavigation();
    const step = () => {
      view.transform.bx++;
      render.updateNavigation();
      vi.advanceTimersByTime(16);
    };
    return {
      render,
      style,
      step,
      setCost(value: number) {
        cost = value;
      },
      get redraws() {
        return redraws;
      },
      get replays() {
        return replays;
      },
    };
  }

  it('keeps the last full-size frame frozen until the slow gesture ends, even after timing improves', () => {
    const f = fixture();
    f.step();
    expect(f.style.transform).not.toBe('');
    f.setCost(5);
    for (let i = 0; i < 50; i++) f.step();
    expect(f.render._navSnapshotTransform).not.toBeNull();
    expect(f.redraws).toBe(0);
    expect(f.replays).toBe(0);
    expect(f.style.transform).not.toBe('');
    expect([f.render._canvas.width, f.render._canvas.height]).toEqual([800, 600]);
    f.render.endNavigation();
    const before = f.redraws;
    vi.advanceTimersByTime(32);
    expect(f.redraws).toBe(before + 1);
    expect(f.style.transform).toBe('');
    f.render.beginNavigation();
    f.step();
    expect(f.replays).toBe(1);
    f.render.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not redraw or replay a slow scene during two seconds of continuous navigation', () => {
    const f = fixture();
    let redraws = 0;
    f.render._renderImpl = () => {
      redraws++;
    };
    for (let i = 0; i < 125; i++) f.step();
    expect(redraws).toBe(0);
    expect(f.replays).toBe(0);
    expect(f.style.transform).not.toBe('');
    f.render.endNavigation();
    vi.advanceTimersByTime(32);
    expect(redraws).toBe(1);
    f.render.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a frozen frame when another gesture overtakes its queued settle redraw', () => {
    const f = fixture();
    f.step();
    f.render.endNavigation();
    f.render.beginNavigation();
    f.setCost(5);
    f.step();
    expect(f.redraws).toBe(0);
    expect(f.replays).toBe(0);
    expect(f.render._computeNavDelta().tx).toBe(2);
    expect(f.style.transform).toBe('translate(2px,0px) scale(1,1)');
    f.render.endNavigation();
    vi.advanceTimersByTime(32);
    expect(f.redraws).toBe(1);
    expect(f.style.transform).toBe('');
    f.render.dispose();
  });

  it('uses the same frozen-frame policy for a slow Canvas2D gesture', () => {
    const f = fixture();
    Reflect.set(f.render._painter, 'renderNavigation', undefined);
    f.render._scheduler = new RenderScheduler({
      fullRedraw: () => f.render._renderFull(),
      requestRedraw: () => f.render._scheduleRender('redraw', undefined, true),
      fastNav: (delta) => f.render._applyFastTransform(delta),
      getSnapshot: () => f.render._captureRenderSnapshot(),
    });
    f.render._scheduler.recordFrame(100, f.render._captureRenderSnapshot());
    for (let i = 0; i < 50; i++) f.step();
    expect(f.redraws).toBe(0);
    expect(f.style.transform).toBe('translate(50px,0px) scale(1,1)');
    f.render.endNavigation();
    vi.advanceTimersByTime(32);
    expect(f.redraws).toBe(1);
    expect(f.style.transform).toBe('');
    f.render.dispose();
  });

  it('keeps healthy camera replay free of geometry preparation during continuous navigation', () => {
    const f = fixture();
    f.render._renderImpl();
    const before = f.redraws;
    for (let i = 0; i < 125; i++) f.step();
    expect(f.replays).toBeGreaterThan(100);
    expect(f.redraws).toBe(before);
    f.render.endNavigation();
    vi.advanceTimersByTime(32);
    expect(f.redraws).toBe(before + 1);
    f.render.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    5, 100,
  ])('defers prepared geometry without blocking explicit redraws at %sms', (cost) => {
    const f = fixture();
    f.render._renderImpl();
    f.setCost(cost);
    f.step();
    const before = f.redraws;
    Reflect.get(f.render, '_schedulePreparedRender').call(f.render);
    f.step();
    expect(f.redraws).toBe(before);
    f.render._scheduleRender();
    vi.advanceTimersByTime(16);
    expect(f.redraws).toBe(before + 1);
    f.render.endNavigation();
    f.render.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    'canvas2d',
    'webgl2',
  ])('refreshes %s labels after an adaptive gesture without a snapshot', (backend) => {
    const f = fixture();
    if (backend === 'canvas2d') Reflect.set(f.render._painter, 'renderNavigation', undefined);
    Reflect.set(f.render, '_labels', {});
    f.render._scheduler = new RenderScheduler({
      fullRedraw: () => f.render._renderFull(),
      requestRedraw: () => f.render._scheduleRender('redraw', undefined, true),
      fastNav: (delta) => f.render._applyFastTransform(delta),
      getSnapshot: () => f.render._captureRenderSnapshot(),
    });
    f.render._scheduler.recordFrame(5, f.render._captureRenderSnapshot());
    f.step();
    expect(f.redraws).toBe(1);
    const before = f.redraws;
    f.render.endNavigation();
    vi.advanceTimersByTime(32);
    expect(f.redraws).toBe(before + 1);
    Reflect.set(f.render, '_labels', null);
    f.render.dispose();
  });

  it('keeps using the snapshot after an unfinished GPU queue completes during the gesture', () => {
    const f = fixture();
    for (let i = 0; i < 125; i++) f.step();
    expect(f.redraws).toBe(0);
    f.setCost(5);
    for (let i = 0; i < 40; i++) f.step();
    expect(f.replays).toBe(0);
    expect(f.redraws).toBe(0);
    f.render.dispose();
  });

  it.each([
    [33, 1],
    [34, 0],
    [Infinity, 0],
  ])('uses the shared frame budget when the GPU timing estimate is %sms', (cost, replays) => {
    const f = fixture();
    f.setCost(cost);
    f.step();
    expect(f.replays).toBe(replays);
    expect(f.redraws).toBe(0);
    expect(f.style.transform === '').toBe(replays === 1);
    f.render.dispose();
  });

  it.each([
    'cancelNavigation',
    'endNavigation',
    'dispose',
  ] as const)('does not leave recovery work after %s', (action) => {
    const f = fixture();
    f.step();
    f.render[action]();
    vi.advanceTimersByTime(32);
    const before = f.redraws;
    vi.advanceTimersByTime(3000);
    expect(f.redraws).toBe(before);
    expect(vi.getTimerCount()).toBe(0);
    f.render.dispose();
  });
});

describe('independent highlight painter', () => {
  it('skips the layer index on edit-only frames and clears the last highlight', () => {
    const transform = new AffineTransform();
    const highlights = { size: 0, renderHighlights: vi.fn() };
    const getVisibleLayerKeys = vi.fn(() => new Map());
    const clear = vi.fn();
    const renderEdits = vi.fn();
    const editState: { mode: 'draw'; draw?: { vertices: [number, number][] } } = {
      mode: 'draw',
      draw: { vertices: [[0, 0]] },
    };
    const render = new CanvasRenderService({
      document: { _highlightManager: highlights, _sources: new Map() },
      editState: { _editState: editState },
      layers: {
        _getVisibleLayerKeys: getVisibleLayerKeys,
        _filterResolver: new FilterResolver(),
      },
      view: { _viewport: { transform, getLineScale: () => 1 } },
    } as never);
    render._overlayPainter = { clear, setTransform: vi.fn() } as never;
    render._editOverlay = { render: renderEdits } as never;

    render._renderEditOverlay();
    expect(renderEdits).toHaveBeenCalledOnce();
    expect(getVisibleLayerKeys).not.toHaveBeenCalled();

    delete editState.draw;
    highlights.size = 1;
    render._renderEditOverlay();
    expect(highlights.renderHighlights).toHaveBeenCalledOnce();
    expect(getVisibleLayerKeys).toHaveBeenCalledOnce();

    highlights.size = 0;
    render._renderEditOverlay();
    render._renderEditOverlay();
    expect(getVisibleLayerKeys).toHaveBeenCalledOnce();
    expect(highlights.renderHighlights).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledTimes(3);
  });

  it.each([
    'canvas2d',
    'webgl2',
    'webgpu',
  ])('uses the overlay with a %s main backend', (backend) => {
    const transform = new AffineTransform();
    const renderHighlights = vi.fn();
    const mask = vi.fn();
    const visible = new Map();
    const sources = new Map();
    const render = new CanvasRenderService({
      document: { _highlightManager: { renderHighlights }, _sources: sources },
      layers: {
        _getVisibleLayerKeys: () => visible,
        _featureMaskForPick: mask,
        _filterResolver: new FilterResolver(),
      },
      view: { _viewport: { geometryLodTolerance: 0 } },
    } as never);
    render._painter = { backend } as never;
    render._overlayPainter = { backend: 'canvas2d' } as never;
    render._renderHighlight(transform, 2);
    expect(renderHighlights).toHaveBeenCalledWith(
      render._overlayPainter,
      sources,
      transform,
      2,
      visible,
      expect.any(Function),
      0,
    );
    const resolveMask = renderHighlights.mock.calls[0][5];
    resolveMask('points', 'layer');
    expect(mask).toHaveBeenCalledWith('points', 'layer');
  });
});

describe('navigation snapshot reference frame', () => {
  it('maps the retained frame and the navigation snapshot into the same current view', () => {
    const transform = new AffineTransform(2, -4, 8, 20);
    const render = new CanvasRenderService({
      view: { _viewport: { transform } },
      events: { fire: vi.fn() },
    } as never);
    Reflect.set(render, '_clearFastTransform', vi.fn());
    Reflect.set(render, '_renderImpl', vi.fn());
    Reflect.set(render, '_captureRenderSnapshot', () => ({
      canvasWidth: 800,
      canvasHeight: 600,
      pixelRatio: 2,
    }));
    Reflect.set(render, '_scheduler', { recordFrame: vi.fn() });
    const applyDelta = vi.spyOn(render, '_applyFastTransform').mockImplementation(() => {});

    expect(render._computeNavDelta()).toEqual({ sx: 1, sy: 1, tx: 0, ty: 0 });
    render._renderFull();
    render.beginNavigation();
    Object.assign(transform, new AffineTransform(6, -2, 1, -4));
    const delta = render._computeNavDelta();
    expect(delta).toEqual({ sx: 3, sy: 0.5, tx: -23, ty: -14 });

    render._painter = { frameComplete: false, framePresented: false, frameRetained: true } as never;
    render._renderFull();
    expect(applyDelta).toHaveBeenCalledExactlyOnceWith(delta);
  });

  it('keeps the last painted transform when a new gesture overtakes a queued settle redraw', () => {
    const transform = { mx: 2, my: -2, bx: 0, by: 0 };
    const render = new CanvasRenderService({
      view: { _viewport: { transform } },
      events: { fire: vi.fn() },
    } as never);
    Reflect.set(render, '_clearFastTransform', vi.fn());
    Reflect.set(render, '_renderImpl', vi.fn());
    Reflect.set(render, '_captureRenderSnapshot', () => ({
      canvasWidth: 800,
      canvasHeight: 600,
      pixelRatio: 1,
    }));
    Reflect.set(render, '_scheduler', { recordFrame: vi.fn(), notifyInteractionEnd: vi.fn() });
    render._renderFull();
    render.beginNavigation();
    transform.bx = 40;
    expect(render._computeNavDelta().tx).toBe(40);
    render.endNavigation();
    render.beginNavigation();
    transform.bx = 60;
    expect(render._computeNavDelta().tx).toBe(60);
    render._renderFull();
    transform.bx = 70;
    expect(render._computeNavDelta().tx).toBe(10);
  });
});
