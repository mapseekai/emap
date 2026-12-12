// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Bounds } from '../../../src/domain/geo/bounds';
import { TopologySource } from '../../../src/engine/map/topology-source';
import { EventDispatcher } from '../../../src/engine/core/events';
import { HandlerManager } from '../../../src/engine/core/handler-manager';
import { DrawFeatureHandler } from '../../../src/engine/core/handlers/draw-feature';
import type { EditMode } from '../../../src/engine/map/edit-state-store';
import { createEditHandlerFixture } from '../../utils/edit-handler-host';
import type { NormalizedPointerEvent } from '../../../src/engine/core/handler';
import { Emap } from '../../../src/engine/map/map';
import { settleContext } from '../../../src/runtime/context/settle';
import type { ControlContext } from '../../../src/runtime/services/controls';
import type { CanvasRenderService } from '../../../src/engine/providers/workspace/render';
import { mapLibrePlugin } from '../../../src/integrations/maplibre/plugin';
import { getDefaultMapshaperAdapter } from '../../../src/integrations/mapshaper/adapter';
import { dragPanPlugin } from '../../../src/runtime/plugins/interactions/drag-pan-plugin';
import { drawFeaturePlugin } from '../../../src/runtime/plugins/interactions/draw-feature-plugin';
import { BasemapControl } from '../../../src/ui/basemap-control';
import { DrawFeatureControl } from '../../../src/ui/draw-feature-control';

let container: HTMLElement;
let map: Emap | undefined;

beforeEach(() => {
  container = document.createElement('div');
  Object.defineProperty(container, 'clientWidth', { value: 800 });
  Object.defineProperty(container, 'clientHeight', { value: 600 });
  document.body.append(container);
  const getContext = function (this: HTMLCanvasElement) {
    return new Proxy(
      { canvas: this, measureText: () => ({ width: 0 }) },
      { get: (target, key) => Reflect.get(target, key) ?? (() => undefined) },
    );
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    getContext as unknown as typeof HTMLCanvasElement.prototype.getContext,
  );
});

afterEach(async () => {
  await map?.dispose();
  map = undefined;
  container.remove();
  vi.restoreAllMocks();
});

async function addRoads(map: Emap, id = 'roads'): Promise<TopologySource> {
  const source = new TopologySource(id);
  await source.replaceDataset({
    info: { crs_string: 'EPSG:4326' },
    arcs: getDefaultMapshaperAdapter().createArcCollection([
      { xx: new Float64Array([2, 5, 8]), yy: new Float64Array([5, 5, 5]) },
    ]),
    layers: [{ name: id, geometry_type: 'polyline', shapes: [[[0]]] }],
  });
  await map.addSource(id, source);
  map.addLayer({ id: `local-${id}`, source: id, type: 'line' });
  map.setExtent(new Bounds(0, 0, 10, 10));
  return source;
}

async function addPlaces(map: Emap): Promise<TopologySource> {
  const source = new TopologySource('places');
  await source.replaceDataset({
    info: { crs_string: 'EPSG:4326' },
    layers: [{ name: 'places', geometry_type: 'point', shapes: [] }],
  });
  await map.addSource('places', source);
  return source;
}

function drawAt(map: Emap, type: 'click' | 'dblclick', longitude: number, latitude: number): void {
  const [clientX, clientY] = map.project(longitude, latitude);
  map.getCanvasContainer().dispatchEvent(new MouseEvent(type, { clientX, clientY, bubbles: true }));
}

function drawButton(title: string): HTMLButtonElement {
  const button = container.querySelector(`button[title="${title}"]`);
  if (!(button instanceof HTMLButtonElement)) throw new Error(`Missing draw control: ${title}`);
  return button;
}

describe('controls mounted through the workspace', () => {
  it.each([
    'explicit removal',
    'factory disposal',
  ] as const)('releases a pending control and its factory ownership after %s', async (method) => {
    map = await Emap.create({ container, preset: 'viewer', renderer: 'canvas2d' });
    const viewer = map;
    const onAdd = vi.fn(() => document.createElement('div'));
    const onRemove = vi.fn();
    const control = { inject: ['testControlDependency'], onAdd, onRemove };
    const release = viewer.controls.registerFactory('test-pending', () => control);
    expect(await viewer.controls.add('test-pending')).toBe(control);
    expect(onAdd).not.toHaveBeenCalled();

    if (method === 'factory disposal') {
      await release();
    } else {
      await Promise.all([viewer.removeControl(control), viewer.removeControl(control)]);
    }
    expect(onRemove).not.toHaveBeenCalled();
    await viewer.addControl(control);
    await release();

    viewer.ctx.plugin({
      name: 'test.control-dependency',
      apply(ctx) {
        ctx.provide('testControlDependency', true);
      },
    });
    await settleContext(viewer.ctx);
    expect(onAdd).toHaveBeenCalledOnce();
    await viewer.removeControl(control);
    await viewer.removeControl(control);
    expect(onRemove).toHaveBeenCalledOnce();
  });

  it('keeps chained fire and on subscriptions scoped across removal and remount', async () => {
    map = await Emap.create({ container, preset: 'viewer', renderer: 'canvas2d' });
    const direct = vi.fn();
    const chained = vi.fn();
    const control = {
      onAdd(context: ControlContext) {
        context.on('control-marker', direct);
        context.fire('control-ready').on('control-marker', chained);
        return document.createElement('div');
      },
      onRemove() {},
    };

    await map.addControl(control);
    map.fire('control-marker');
    expect(direct).toHaveBeenCalledOnce();
    expect(chained).toHaveBeenCalledOnce();
    await map.removeControl(control);
    map.fire('control-marker');
    expect(direct).toHaveBeenCalledOnce();
    expect(chained).toHaveBeenCalledOnce();

    await map.addControl(control);
    map.fire('control-marker');
    expect(direct).toHaveBeenCalledTimes(2);
    expect(chained).toHaveBeenCalledTimes(2);
  });

  it.each([
    'control-marker',
    'feature:click',
  ] as const)('keeps each owner of the same %s callback subscribed independently', async (type) => {
    map = await Emap.create({ container, preset: 'viewer', renderer: 'canvas2d' });
    const viewer = map;
    if (type === 'feature:click') await addRoads(viewer);
    const listener = vi.fn();
    const notify = () => {
      if (type === 'feature:click') drawAt(viewer, 'click', 5, 5);
      else viewer.fire(type);
    };
    const makeControl = () => {
      let context: ControlContext;
      return {
        onAdd(scoped: ControlContext) {
          context = scoped;
          if (type === 'feature:click') {
            context.on(type, { source: 'roads' }, listener);
            context.on(type, { source: 'unmatched' }, listener);
          } else {
            context.on(type, listener);
          }
          return document.createElement('div');
        },
        onRemove() {},
        unsubscribe() {
          context.off(type, listener);
        },
      };
    };
    const first = makeControl();
    const second = makeControl();
    viewer.on(type, listener);
    await viewer.addControl(first);
    await viewer.addControl(second);
    notify();
    expect(listener).toHaveBeenCalledTimes(3);

    first.unsubscribe();
    notify();
    expect(listener).toHaveBeenCalledTimes(5);
    await viewer.removeControl(first);
    await viewer.removeControl(second);
    notify();
    expect(listener).toHaveBeenCalledTimes(6);
  });

  it('checks the registered handler before exposing its built-in control API', async () => {
    map = await Emap.create({ container, preset: 'viewer', renderer: 'canvas2d' });
    const { controlContext, interaction } = map.ctx;
    expect(controlContext.boxSelect).toBe(map.boxSelect);

    const replacement = {
      name: 'boxSelect',
      enable() {},
      disable() {},
      isEnabled: () => false,
      setOptions() {},
      getOptions: () => ({}),
      handlePointer: () => 'passthrough' as const,
    };
    const release = interaction.register(replacement);
    expect(interaction.require('boxSelect')).toBe(replacement);
    expect(() => controlContext.boxSelect).toThrow(/expected BoxSelectHandler/);
    release();
    expect(() => controlContext.boxSelect).toThrow(/Interaction plugin is not loaded/);
  });

  it('commits an in-flight road sketch after installing and removing an inactive point control', async () => {
    map = await Emap.create({ container, preset: 'editor', renderer: 'canvas2d' });
    await addRoads(map);
    const places = await addPlaces(map);
    const roads = map.getSource('roads');
    const created = vi.fn();
    map.on('feature_created', created);
    const line = new DrawFeatureControl({ source: 'roads', type: 'polyline', snapToVertex: false });
    const point = new DrawFeatureControl({ source: 'places', type: 'point' });
    await map.addControl(line);
    const lineButton = drawButton('Draw Polyline');
    lineButton.click();
    drawAt(map, 'click', 2, 3);

    await map.addControl(point, 'top-right');
    drawAt(map, 'click', 4, 3);
    drawAt(map, 'dblclick', 4, 3);
    expect(roads?.getDataset()?.layers[0]?.shapes).toEqual([[[0]], [[1]]]);
    expect(places.getDataset()?.layers[0]?.shapes).toEqual([]);
    expect(created).toHaveBeenLastCalledWith(
      expect.objectContaining({
        source: 'roads',
        layer: roads?.getLayers()[0]?.id,
        geometryType: 'polyline',
      }),
    );

    await map.removeControl(point);
    expect(lineButton.getAttribute('aria-pressed')).toBe('true');
    expect(map.drawFeature.isEnabled()).toBe(true);
    drawAt(map, 'click', 2, 4);
    drawAt(map, 'click', 4, 4);
    drawAt(map, 'dblclick', 4, 4);
    expect(roads?.getDataset()?.layers[0]?.shapes).toEqual([[[0]], [[1]], [[2]]]);
  });

  it('keeps an active control sketch on its source while configuring the next API drawing', async () => {
    map = await Emap.create({ container, preset: 'editor', renderer: 'canvas2d' });
    const roads = await addRoads(map);
    const other = await addRoads(map, 'other');
    const line = new DrawFeatureControl({
      source: 'roads',
      type: 'polyline',
      snapToVertex: false,
    });
    await map.addControl(line);
    const button = drawButton('Draw Polyline');
    button.click();
    drawAt(map, 'click', 2, 3);

    map.drawFeature.setOptions({ source: 'other', type: 'polyline', snapToVertex: false });
    drawAt(map, 'click', 4, 3);
    drawAt(map, 'dblclick', 4, 3);
    expect(roads.getDataset()?.layers[0]?.shapes).toHaveLength(2);
    expect(other.getDataset()?.layers[0]?.shapes).toHaveLength(1);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(map.drawFeature.getOptions().source).toBe('roads');

    button.click();
    expect(button.getAttribute('aria-pressed')).toBe('false');
    map.drawFeature.enable();
    drawAt(map, 'click', 2, 4);
    drawAt(map, 'click', 4, 4);
    drawAt(map, 'dblclick', 4, 4);
    expect(roads.getDataset()?.layers[0]?.shapes).toHaveLength(2);
    expect(other.getDataset()?.layers[0]?.shapes).toHaveLength(2);
  });

  it('transfers drawing to a point control mounted outside the current tool group', async () => {
    map = await Emap.create({ container, preset: 'editor', renderer: 'canvas2d' });
    await addRoads(map);
    const places = await addPlaces(map);
    const created = vi.fn();
    map.on('feature_created', created);
    const line = new DrawFeatureControl({
      source: 'roads',
      type: 'polyline',
      snapSources: ['roads'],
    });
    const point = new DrawFeatureControl({ source: 'places', type: 'point' });
    await map.addControl(line);
    await map.addControl(point, 'top-right');
    const lineButton = drawButton('Draw Polyline');
    const pointButton = drawButton('Draw Point');
    lineButton.click();
    drawAt(map, 'click', 2, 3);
    pointButton.click();

    expect(lineButton.getAttribute('aria-pressed')).toBe('false');
    expect(pointButton.getAttribute('aria-pressed')).toBe('true');
    expect(map.drawFeature.getOptions().snapSources).toBeUndefined();
    await map.removeControl(line);
    drawAt(map, 'click', 4, 3);
    expect(places.getDataset()?.layers[0]?.shapes).toHaveLength(1);
    expect(map.getSource('roads')?.getDataset()?.layers[0]?.shapes).toHaveLength(1);
    expect(created).toHaveBeenLastCalledWith(
      expect.objectContaining({
        source: 'places',
        layer: places.getLayers()[0]?.id,
        geometryType: 'point',
      }),
    );

    await map.removeControl(point);
    expect(map.drawFeature.isEnabled()).toBe(false);
  });

  it('leaves a direct API drawing active even when restarted during an owned drawing shutdown', async () => {
    map = await Emap.create({ container, preset: 'editor', renderer: 'canvas2d' });
    const editor = map;
    await addRoads(editor);
    const places = await addPlaces(editor);
    const line = new DrawFeatureControl({ source: 'roads', type: 'polyline' });
    const point = new DrawFeatureControl({ source: 'places', type: 'point' });
    editor.drawFeature.setOptions({ source: 'places', type: 'point' });
    editor.drawFeature.enable();
    await editor.addControl(line);
    await editor.addControl(point, 'top-right');
    await editor.removeControl(point);
    expect(editor.drawFeature.isEnabled()).toBe(true);
    expect(drawButton('Draw Polyline').getAttribute('aria-pressed')).toBe('false');
    drawAt(editor, 'click', 4, 3);
    expect(places.getDataset()?.layers[0]?.shapes).toHaveLength(1);
    editor.drawFeature.disable();

    let restart = false;
    editor.on('editmodechange', ({ mode }) => {
      if (mode !== 'none' || !restart) return;
      restart = false;
      editor.drawFeature.enable();
    });
    drawButton('Draw Polyline').click();
    restart = true;
    editor.drawFeature.disable();

    expect(editor.drawFeature.isEnabled()).toBe(true);
    expect(drawButton('Draw Polyline').getAttribute('aria-pressed')).toBe('false');
    await editor.removeControl(line);
    drawAt(editor, 'click', 7, 4);
    expect(places.getDataset()?.layers[0]?.shapes).toHaveLength(2);
    expect(editor.getSource('roads')?.getDataset()?.layers[0]?.shapes).toHaveLength(1);
  });

  it('reports an already mounted optional provider once and reports its removal once', async () => {
    map = await Emap.create({ container, preset: 'viewer', renderer: 'canvas2d' });
    const provider = map.ctx.plugin(mapLibrePlugin);
    await provider;
    const seen = vi.fn();
    let unsubscribe: (() => void) | undefined;
    await map.addControl({
      onAdd(context) {
        unsubscribe = context.watchMapLibreServices!(seen);
        return document.createElement('div');
      },
      onRemove() {
        unsubscribe?.();
      },
    });
    expect(seen.mock.calls).toHaveLength(1);
    expect(seen.mock.calls[0][0]).toBeDefined();
    await provider.dispose();
    expect(seen.mock.calls.slice(1)).toEqual([[undefined]]);
  });

  it.each([
    false,
    true,
  ])('releases navigation on drag plugin disposal (released first: %s)', async (releasedFirst) => {
    map = await Emap.create({
      container,
      preset: 'viewer',
      renderer: 'canvas2d',
      excludePlugins: ['feature.interaction.drag-pan'],
    });
    const render = map.ctx.render as CanvasRenderService;
    const setInteracting = vi.fn();
    render._painter.setInteracting = setInteracting;
    const ended = vi.fn();
    map.on('interactionend', ended);
    const canvas = map.getCanvasContainer();
    const pointer = (target: EventTarget, type: string) => {
      target.dispatchEvent(new MouseEvent(type, { clientX: 30, clientY: 30, bubbles: true }));
    };
    const fiber = map.ctx.plugin(dragPanPlugin);
    await fiber;
    pointer(canvas, 'pointerdown');
    expect(render._navSnapshotTransform).not.toBeNull();
    expect(setInteracting.mock.calls).toEqual([[true]]);
    if (releasedFirst) pointer(window, 'pointerup');

    await fiber.dispose();
    pointer(window, 'pointerup');
    expect(render._navSnapshotTransform).toBeNull();
    expect(setInteracting.mock.calls).toEqual([[true], [false]]);
    expect(ended).toHaveBeenCalledTimes(1);

    await map.ctx.plugin(dragPanPlugin);
    pointer(canvas, 'pointerdown');
    pointer(window, 'pointerup');
    expect(render._navSnapshotTransform).toBeNull();
    expect(setInteracting.mock.calls).toEqual([[true], [false], [true], [false]]);
    expect(ended).toHaveBeenCalledTimes(2);
  });
  it.each([
    'viewer',
    undefined,
  ] as const)('toggles a local layer in preset %s without MapLibre', async (preset) => {
    map = await Emap.create({ container, preset, renderer: 'canvas2d' });
    await addRoads(map);
    await map.controls.add('layers');
    container.querySelector<HTMLButtonElement>('.emap-panel-trigger')!.click();

    const checkbox = container.querySelector<HTMLInputElement>('input[value="local-roads"]')!;
    expect(checkbox.checked).toBe(true);
    checkbox.click();
    expect(map.getRenderedLayers()[0]?.layout?.visibility).toBe('none');
    expect(container.querySelector<HTMLElement>('.emap-layer-group--online')?.hidden).toBe(true);
  });

  it('updates the online section when MapLibre is installed and removed', async () => {
    map = await Emap.create({ container, preset: 'viewer', renderer: 'canvas2d' });
    const control = await map.controls.add('layers');
    const online = container.querySelector<HTMLElement>('.emap-layer-group--online')!;
    const provider = map.ctx.plugin(mapLibrePlugin);
    await provider;
    const manager = map.mapLibreServices;
    await manager.addService({
      id: 'traffic',
      name: 'Traffic',
      role: 'overlay',
      sources: {
        traffic: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      },
      layers: [{ id: 'traffic', type: 'line', source: 'traffic' }],
    });
    expect(online.hidden).toBe(false);
    expect(online.querySelector<HTMLInputElement>('input')?.value).toBe('traffic');

    await provider.dispose();
    expect(online.hidden).toBe(true);
    expect(online.querySelector('input')).toBeNull();

    const next = map.ctx.plugin(mapLibrePlugin);
    await next;
    expect(online.hidden).toBe(false);
    await map.removeControl(control);
    expect(online.isConnected).toBe(false);
    await next.dispose();
  });

  it('remounts a legacy basemap through the map and rejects external registry conflicts', async () => {
    map = await Emap.create({ container, preset: 'viewer', renderer: 'canvas2d' });
    const viewer = map;
    const provider = viewer.ctx.plugin(mapLibrePlugin);
    await provider;
    const manager = viewer.mapLibreServices;
    const options = {
      styles: [{ name: 'Offline test style', url: 'https://maps.test/style.json' }],
    };
    const control = new BasemapControl(options);
    await viewer.addControl(control);
    const [registered] = manager.getServices();
    expect(registered).toMatchObject({ id: 'emap-legacy-basemap-0', name: options.styles[0].name });

    await viewer.removeControl(control);
    expect(manager.getServices()).toEqual([registered]);
    await viewer.addControl(control);
    expect(manager.getServices()).toEqual([registered]);
    expect(container.querySelector('.emap-basemap-options')?.textContent).toContain(
      registered.name,
    );
    await viewer.removeControl(control);
    await expect(viewer.addControl(new BasemapControl(options))).rejects.toThrow(
      /legacy.*registry/,
    );
    await manager.updateService(registered.id, { ...registered, name: 'Externally edited' });
    await expect(viewer.addControl(control)).rejects.toThrow(/legacy.*registry/);
    expect(manager.getServices()[0]?.name).toBe('Externally edited');

    await provider.dispose();
    await viewer.ctx.plugin(mapLibrePlugin);
    const replacement = viewer.mapLibreServices;
    expect(replacement).not.toBe(manager);
    await viewer.addControl(control);
    expect(replacement.getServices()).toEqual([registered]);
  });

  it('keeps all vertex buttons in sync when the handler or another tool changes modes', async () => {
    map = await Emap.create({ container, preset: 'editor', renderer: 'canvas2d' });
    await map.controls.add('vertex-edit');
    const button = container.querySelector<HTMLButtonElement>('button.emap-ctrl-edit')!;
    button.click();
    expect(map.getEditMode()).toBe('vertex');
    expect(button.getAttribute('aria-pressed')).toBe('true');

    map.setEditMode('none');
    expect(map.vertexEdit.isEnabled()).toBe(false);
    expect(button.getAttribute('aria-pressed')).toBe('false');

    map.vertexEdit.enable();
    await map.controls.add('edit-toolbar');
    const toolbarButton = container.querySelector<HTMLButtonElement>(
      '.emap-edit-toolbar button.emap-ctrl-edit',
    )!;
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(toolbarButton.getAttribute('aria-pressed')).toBe('true');

    map.measure.enable();
    expect(map.getEditMode()).toBe('measure');
    expect(map.vertexEdit.isEnabled()).toBe(false);
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(toolbarButton.getAttribute('aria-pressed')).toBe('false');
  });

  it('preserves vertex editing when a synchronous mode listener returns to vertex', async () => {
    map = await Emap.create({ container, preset: 'editor', renderer: 'canvas2d' });
    await map.controls.add('vertex-edit');
    const button = container.querySelector<HTMLButtonElement>('button.emap-ctrl-edit')!;
    map.on('editmodechange', ({ mode }) => {
      if (mode === 'measure') map!.setEditMode('vertex');
    });
    button.click();
    map.measure.enable();

    expect(map.getEditMode()).toBe('vertex');
    expect(map.vertexEdit.isEnabled()).toBe(true);
    expect(map.measure.isEnabled()).toBe(false);
    expect(button.getAttribute('aria-pressed')).toBe('true');
  });

  it.each([
    false,
    true,
  ])('discards the drag preview on a tool switch (batch: %s)', async (batch) => {
    map = await Emap.create({ container, preset: 'editor', renderer: 'canvas2d' });
    await addRoads(map);
    map.vertexEdit.setOptions({ snapToEdge: false, snapToVertex: false });
    map.vertexEdit.enable();
    const vertices = () => {
      const arcs = map!.getSource('roads')?.getArcs();
      return [arcs?.getVertex2?.(0), arcs?.getVertex2?.(1)];
    };
    const pointer = (kind: NormalizedPointerEvent['kind'], longitude: number, latitude: number) => {
      const [x, y] = map!.project(longitude, latitude);
      map!.vertexEdit.handlePointer({
        kind,
        point: { x, y },
        modifiers: { shift: false, ctrl: false, alt: false, meta: false },
        button: 0,
        originalEvent: new MouseEvent(kind),
      });
    };
    if (batch) {
      pointer('down', 1, 4);
      pointer('move', 6, 6);
      pointer('up', 6, 6);
    }
    pointer('move', 5, 5);
    pointer('down', 5, 5);
    pointer('move', 6, 7);
    const [first, second] = vertices();
    expect(second).not.toEqual([5, 5]);
    if (batch) expect(first).not.toEqual([2, 5]);
    else expect(first).toEqual([2, 5]);
    expect(map.canUndo()).toBe(false);

    map.measure.enable();
    expect(map.getEditMode()).toBe('measure');
    expect(vertices()).toEqual([
      [2, 5],
      [5, 5],
    ]);
    expect(map.canUndo()).toBe(false);
  });

  it('drops stale vertex hover after each history traversal', async () => {
    map = await Emap.create({ container, preset: 'editor', renderer: 'canvas2d' });
    await addRoads(map);
    map.vertexEdit.enable();
    for (const label of ['one', 'two']) map.pushCommand({ label, do() {}, undo() {} });

    const [x, y] = map.project(5, 5);
    const pointer = (kind: NormalizedPointerEvent['kind']): NormalizedPointerEvent => ({
      kind,
      point: { x, y },
      modifiers: { shift: false, ctrl: false, alt: false, meta: false },
      button: 0,
      originalEvent: new MouseEvent(kind),
    });
    const hover = () => map!.vertexEdit.handlePointer(pointer('move'));
    const contextMenu = () => map!.vertexEdit.handlePointer(pointer('contextmenu'));
    hover();
    contextMenu();
    expect(document.querySelector('#emap-ctx-menu')).toBeTruthy();
    map.vertexEdit.disable();
    map.vertexEdit.enable();

    for (const traverse of [
      () => map!.undo(),
      () => map!.undo(),
      () => map!.redo(),
      () => map!.redo(),
    ]) {
      hover();
      expect(traverse()).toBe(true);
      contextMenu();
      expect(document.querySelector('#emap-ctx-menu')).toBeNull();
    }
  });

  it('opens the vertex menu from a canvas gesture and restores canvas focus on Escape', async () => {
    map = await Emap.create({ container, preset: 'editor', renderer: 'canvas2d' });
    await addRoads(map);
    map.vertexEdit.enable();
    const canvas = map.getCanvasContainer();
    canvas.tabIndex = 0;
    canvas.focus();
    const [clientX, clientY] = map.project(5, 5);
    canvas.dispatchEvent(new MouseEvent('pointermove', { clientX, clientY, bubbles: true }));
    canvas.dispatchEvent(
      new MouseEvent('contextmenu', { clientX, clientY, bubbles: true, button: 2 }),
    );
    const menu = document.getElementById('emap-ctx-menu');
    const item = menu?.querySelector('[role="menuitem"]');
    expect(item).toBeTruthy();
    expect(document.activeElement).toBe(item);
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.activeElement?.dispatchEvent(escape);

    expect(escape.defaultPrevented).toBe(true);
    expect(menu?.isConnected).toBe(false);
    expect(document.activeElement).toBe(canvas);
  });
});

it('releases direct handler subscriptions after mode switches, toggles and unregister', () => {
  const bus = new EventDispatcher();
  const on = vi.spyOn(bus, 'on');
  const off = vi.spyOn(bus, 'off');
  let mode: EditMode = 'none';
  const setEditMode = (next: EditMode) => {
    if (mode === next) return;
    mode = next;
    bus.fire('editmodechange', { mode });
  };
  const host = createEditHandlerFixture({
    on: bus.on.bind(bus),
    off: bus.off.bind(bus),
    getEditMode: () => mode,
    setEditMode,
  });
  const handler = new DrawFeatureHandler(host, { source: 'roads', type: 'polyline' });
  const unregister = new HandlerManager().register(handler);

  expect(on.mock.calls.filter(([type]) => type === 'editmodechange')).toHaveLength(0);
  handler.enable();
  setEditMode('vertex');
  expect(handler.isEnabled()).toBe(false);
  expect(mode).toBe('vertex');
  handler.enable();
  handler.disable();
  handler.enable();
  unregister();
  expect(handler.isEnabled()).toBe(false);
  expect(mode).toBe('none');
  const modeListeners = on.mock.calls.filter(([type]) => type === 'editmodechange');
  expect(modeListeners).toHaveLength(3);
  expect(new Set(modeListeners.map(([, listener]) => listener)).size).toBe(1);
  expect(off.mock.calls.filter(([type]) => type === 'editmodechange')).toEqual(modeListeners);
});

it('releases active Cordis handlers and keeps cleanup bounded across tool toggles', async () => {
  map = await Emap.create({ container, preset: 'viewer', renderer: 'canvas2d' });
  const fiber = map.ctx.plugin(drawFeaturePlugin);
  await fiber;
  const handler = map.drawFeature;
  handler.setOptions({ source: 'roads', type: 'polyline' });
  const effectCount = fiber.getEffects().length;
  for (let cycle = 0; cycle < 3; cycle++) {
    handler.enable();
    expect(handler.isEnabled()).toBe(true);
    handler.disable();
    expect(handler.isEnabled()).toBe(false);
  }
  expect(fiber.getEffects()).toHaveLength(effectCount);
  const bus = map.ctx.mapEvents;
  const on = vi.spyOn(bus, 'on');
  const off = vi.spyOn(bus, 'off');
  handler.enable();
  const subscription = on.mock.calls.find(([type]) => type === 'editmodechange');
  expect(subscription).toBeDefined();
  await fiber.dispose();
  expect(off.mock.calls).toContainEqual(subscription);
  expect(handler.isEnabled()).toBe(false);
  expect(map.getEditMode()).toBe('none');
});

describe('keyboard ownership with two editors in one document', () => {
  let first: Emap;
  let second: Emap;
  let other: HTMLElement;

  beforeEach(async () => {
    other = document.createElement('div');
    Object.defineProperty(other, 'clientWidth', { value: 800 });
    Object.defineProperty(other, 'clientHeight', { value: 600 });
    document.body.append(other);
    first = map = await Emap.create({ container, preset: 'editor', renderer: 'canvas2d' });
    second = await Emap.create({ container: other, preset: 'editor', renderer: 'canvas2d' });
    await Promise.all([addRoads(first), addRoads(second)]);
  });

  afterEach(async () => {
    await second?.dispose();
    other.remove();
  });

  const pointer = (
    editor: Emap,
    kind: NormalizedPointerEvent['kind'],
    longitude: number,
    latitude: number,
  ): NormalizedPointerEvent => {
    const [x, y] = editor.project(longitude, latitude);
    return {
      kind,
      point: { x, y },
      modifiers: { shift: false, ctrl: false, alt: false, meta: false },
      button: 0,
      originalEvent: new MouseEvent(kind),
    };
  };

  function enableVertexEditing() {
    for (const editor of [first, second]) {
      editor.vertexEdit.enable();
      editor.vertexEdit.handlePointer(pointer(editor, 'move', 5, 5));
    }
  }

  it('deletes a hovered vertex only in the editor containing the key target', () => {
    enableVertexEditing();

    const secondCanvas = second.getCanvasContainer();
    secondCanvas.tabIndex = -1;
    secondCanvas.focus();
    secondCanvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));

    expect(first.getSource('roads')?.getArcs()?.getPointCount?.()).toBe(3);
    expect(second.getSource('roads')?.getArcs()?.getPointCount?.()).toBe(2);
    expect(first.canUndo()).toBe(false);
    expect(second.canUndo()).toBe(true);
  });

  it('routes an unscoped Delete to the last canvas that received the pointer', () => {
    enableVertexEditing();

    const { x, y } = pointer(first, 'move', 5, 5).point;
    first
      .getCanvasContainer()
      .dispatchEvent(new MouseEvent('pointermove', { clientX: x, clientY: y, bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete' }));

    expect(first.getSource('roads')?.getArcs()?.getPointCount?.()).toBe(2);
    expect(second.getSource('roads')?.getArcs()?.getPointCount?.()).toBe(3);
  });

  it('keeps unscoped Delete available to the sole active editor', () => {
    first.vertexEdit.enable();
    first.vertexEdit.handlePointer(pointer(first, 'move', 5, 5));
    second
      .getCanvasContainer()
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    expect(first.getSource('roads')?.getArcs()?.getPointCount?.()).toBe(3);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete' }));
    expect(first.getSource('roads')?.getArcs()?.getPointCount?.()).toBe(2);
    expect(second.getSource('roads')?.getArcs()?.getPointCount?.()).toBe(3);
  });

  it('keeps the other editor’s measurement when Escape cancels this one', async () => {
    for (const editor of [first, second]) {
      editor.measure.enable();
      await vi.waitFor(() => {
        editor.measure.handlePointer(pointer(editor, 'click', 3, 5));
        expect(editor.measure.getResult().vertices.length).toBeGreaterThan(0);
      });
    }
    second
      .getCanvasContainer()
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(first.measure.getResult().vertices.length).toBeGreaterThan(0);
    expect(second.measure.getResult().vertices).toHaveLength(0);
  });

  it('keeps the other editor’s translation active when Escape cancels this one', () => {
    for (const editor of [first, second]) {
      editor.select([{ source: 'roads', layer: 'roads', id: 0 }]);
      editor.transformFeature.enable();
      expect(editor.transformFeature.handlePointer(pointer(editor, 'down', 5, 5))).toBe(
        'exclusive',
      );
      editor.transformFeature.handlePointer(pointer(editor, 'move', 6, 6));
    }
    second
      .getCanvasContainer()
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    first.transformFeature.handlePointer(pointer(first, 'up', 6, 6));
    second.transformFeature.handlePointer(pointer(second, 'up', 6, 6));
    expect(first.canUndo()).toBe(true);
    expect(second.canUndo()).toBe(false);
  });

  it('keeps a draw sketch when Escape is targeted at another editor’s ring sketch', () => {
    first.drawFeature.setOptions({ source: 'roads', type: 'polyline' });
    first.drawFeature.enable();
    second.ringEdit.enable();
    first.drawFeature.handlePointer(pointer(first, 'click', 2, 5));
    second.ringEdit.handlePointer(pointer(second, 'click', 3, 4));
    expect(first.ctx.editState._editState.draw?.vertices).toHaveLength(1);
    expect(second.ctx.editState._editState.draw?.vertices).toHaveLength(1);

    second
      .getCanvasContainer()
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    expect(first.ctx.editState._editState.draw?.vertices).toHaveLength(1);
    expect(second.ctx.editState._editState.draw).toBeNull();
  });
});
