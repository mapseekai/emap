import { defineComponent } from 'cordis';
import type { XY } from '../../domain/data/dataset';
import type { FeatureRef } from '../../domain/data/references';
import { parseCRS, type CRS } from '../../domain/geo/crs/crs';
import type { CameraState } from '../../domain/snapshots/map';
import type { CameraTransition, ScaleOptions } from '../../domain/style/camera';
import { scaleMetrics } from '../../engine/view/scale';
import type { AccessAction, Authorize } from '../../domain/source/access';
import type { SourceAddOptions, SourceConfig, SourceEntry } from '../../domain/source/config';
import type {
  LabelOptions,
  LayerSpecification,
  StyleExpression,
  SymbolStyle,
} from '../../domain/style/specification';
import type { Extent, Renderer } from '../../domain/style/view';
import { MapSurface } from '../../engine/view/surface';
import { checkId } from '../../engine/workspace/import/targets';
import { EmapError } from '../../shared/emap-error';
import type { Runtime, ScopeAPI } from '../composition/api';
import { emitLocal } from '../composition/events';
import type { PluginEntry, Preset } from '../composition/presets';
import { createScope, leaseInstalled } from '../composition/scope';
import type { EmapEvents, EmapServices, WorkspaceView } from '../contracts';
import { installSurface, createScene } from '../plugins/view/client';
import { attachWorkspace, Workspace, type WorkspaceOptions } from './workspace';

export interface EmapOptions {
  readonly container: HTMLElement | string;
  readonly instanceId?: string;
  readonly renderer?: Renderer;
  readonly workspace?: Workspace;
  /** Import budget for a newly created workspace. A borrowed workspace owns its limits. */
  readonly limits?: WorkspaceOptions['limits'];
  readonly runtime?: Runtime;
  readonly preset?: Preset;
  readonly plugins?: readonly PluginEntry[];
  readonly readOnly?: boolean;
  readonly authorize?: Authorize;
  readonly crs?: CRS | string;
  readonly extent?: Extent;
  readonly pixelRatio?: number;
  /** GPU geometry cache retained between frames, in bytes per map. Defaults to 128 MiB. Zero disables reuse. */
  readonly gpuMeshBudgetBytes?: number;
  readonly autoResize?: boolean;
}

export type ControlPosition = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

export interface MapControl {
  readonly position?: ControlPosition;
  onAdd(map: MapInstance): HTMLElement;
  onRemove(map: MapInstance): void;
}

type LocalScope = ScopeAPI<EmapServices, EmapEvents>;
type Binding = ReturnType<typeof attachWorkspace>;

function resolveContainer(input: EmapOptions['container']) {
  const container = typeof input === 'string' ? globalThis.document?.getElementById(input) : input;
  if (!container?.ownerDocument)
    throw new EmapError('INVALID_INPUT', 'A map container is required');
  return container;
}
function missing(): never {
  throw new EmapError('SERVICE_UNAVAILABLE', 'Wait for the map to become ready');
}

/** One map binds display services to a caller and never owns a borrowed workspace. */
export class MapInstance implements LocalScope {
  readonly instanceId: string;
  readonly readOnly: boolean;
  readonly #container: HTMLElement;
  readonly #scope: LocalScope;
  readonly #corners = new Map<ControlPosition, HTMLElement>();
  readonly #controls = new Map<MapControl, HTMLElement>();
  readonly #attaching = new Set<MapControl>();
  #binding?: Binding;
  #surface?: MapSurface;

  constructor(options: EmapOptions, preset: Preset, editing: boolean) {
    this.#container = resolveContainer(options.container);
    this.instanceId = options.instanceId ?? crypto.randomUUID();
    checkId(this.instanceId);
    this.readOnly = options.readOnly ?? (!editing && !!options.workspace);
    const renderer = options.renderer ?? 'canvas2d';
    if (!['canvas2d', 'webgl2', 'webgpu'].includes(renderer))
      throw new EmapError('INVALID_INPUT', 'Unknown renderer');
    const { gpuMeshBudgetBytes } = options;
    if (
      gpuMeshBudgetBytes !== undefined &&
      (!Number.isSafeInteger(gpuMeshBudgetBytes) || gpuMeshBudgetBytes < 0)
    )
      throw new EmapError('INVALID_INPUT', 'Expected a non-negative GPU mesh budget in bytes');
    if (
      options.workspace &&
      (options.authorize ||
        options.limits ||
        (options.runtime && options.workspace.runtime !== options.runtime))
    ) {
      throw new EmapError(
        'INVALID_INPUT',
        'A borrowed workspace owns its access policy, import limits and runtime',
      );
    }
    const crs = options.crs ? parseCRS(options.crs) : undefined;
    const workspace =
      options.workspace ??
      new Workspace({
        preset,
        runtime: options.runtime,
        authorize: options.authorize,
        limits: options.limits,
        crs,
      });
    const core = defineComponent({
      name: 'map.client',
      apply: async (ctx) => {
        const factory = workspace.runtime.ctx.get('painterFactory');
        const requested = options.workspace ? (options.preset?.runtime ?? []) : [];
        if (factory || requested.length)
          ctx.effect(() =>
            leaseInstalled(workspace.runtime, requested, factory ? ['painterFactory'] : []),
          );
        const required =
          editing && !this.readOnly ? ['workspaceData', 'mutation'] : ['workspaceData'];
        const parents = options.workspace ? (options.preset?.workspace ?? []) : [];
        ctx.effect(() => leaseInstalled(workspace, parents, required));
        const binding = attachWorkspace(workspace, this.instanceId, this.readOnly, editing);
        this.#binding = binding;
        const { caller, data, view } = binding;
        ctx.effect(() => () => {
          caller.close();
          this.#binding = undefined;
        });
        if (editing && !this.readOnly && !view.services.has('mutation'))
          throw new EmapError(
            'DEPENDENCY_MISSING',
            'An editor needs a workspace with mutation installed',
          );
        await caller.refresh(data.catalog.accessIds());
        caller.checkpoint();
        const container = this.#container;
        const position = container.style.position;
        if (
          container.ownerDocument.defaultView?.getComputedStyle(container).position === 'static'
        ) {
          container.style.position = 'relative';
          ctx.effect(() => () => {
            if (container.style.position === 'relative') container.style.position = position;
          });
        }
        const surface = new MapSurface(
          {
            container,
            instanceId: this.instanceId,
            crs,
            pixelRatio: options.pixelRatio,
            gpuMeshBudgetBytes,
            maxInputBytes: data.readers.maxBytes,
            autoResize: options.autoResize,
          },
          data.catalog,
          data.access,
          caller,
        );
        this.#surface = surface;
        const release = installSurface(this, surface);
        ctx.effect(() => () => {
          try {
            const failures: unknown[] = [];
            for (const control of this.#controls.keys()) {
              try {
                this.removeControl(control);
              } catch (error) {
                failures.push(error);
              }
            }
            if (failures.length) throw new AggregateError(failures, 'Map controls could not close');
          } finally {
            release();
            this.#surface = undefined;
          }
        });
        if (options.extent) surface.camera.setExtent(options.extent, true);
        const forward = <K extends keyof EmapEvents & string>(key: K) => {
          surface.on<EmapEvents[K]>(key, (event) => emitLocal(ctx, key, event));
        };
        forward('style');
        forward('move');
        forward('crs');
        forward('resize');
        forward('commit');
        forward('tool');
        forward('render');
        forward('error');
        forward('access-changed');
        forward('rastererror');
        if (caller.editing) {
          const flags = () => (this.canUndo() ? 1 : 0) | (this.canRedo() ? 2 : 0);
          let previous = flags();
          const historyChanged = () => {
            const next = flags();
            if (next === previous) return;
            previous = next;
            emitLocal(ctx, 'history-changed', undefined);
          };
          data.catalog.on('commit', historyChanged).on('history-reset', historyChanged);
          data.access.on('refresh', historyChanged);
          ctx.effect(() => () => {
            data.catalog.off('commit', historyChanged).off('history-reset', historyChanged);
            data.access.off('refresh', historyChanged);
          });
        }
        surface.on('interactionstart', () => emitLocal(ctx, 'interactionstart', undefined));
        surface.on('interactionend', () => emitLocal(ctx, 'interactionend', undefined));
        surface.on('sources', () => emitLocal(ctx, 'sources', undefined));
        ctx.provide('createMapScene', () => (factory ?? createScene)(surface, options.renderer));
        ctx.provide('clientMap', this);
        ctx.provide('mapPersistence', surface.persistence());
      },
    });
    this.#scope = createScope<EmapServices, EmapEvents>({
      kind: 'emap',
      parents: [workspace],
      owned: options.workspace ? [] : [workspace],
      plugins: [core, ...(preset.emap ?? []), ...(options.plugins ?? [])],
    });
  }

  get #local() {
    if (this.#closing) throw new EmapError('SERVICE_DISPOSED', 'Map closed');
    return this.#surface ?? missing();
  }
  get ctx() {
    return this.#scope.ctx;
  }
  get ready() {
    return this.#scope.ready;
  }
  get services() {
    return this.#scope.services;
  }
  get workspace(): WorkspaceView {
    return this.#binding?.view ?? missing();
  }
  get sources() {
    return this.workspace.sources;
  }
  get features() {
    return this.workspace.services.require('features');
  }
  get topology() {
    return this.workspace.services.require('topology');
  }
  get rasters() {
    return this.workspace.services.require('rasters');
  }
  get raster() {
    return this.services.require('raster');
  }
  get snapshot() {
    return this.services.require('snapshot');
  }
  get tools() {
    return this.services.require('interactions');
  }
  get interactions() {
    return this.tools;
  }
  get rendering() {
    return this.services.require('rendering');
  }
  get selection() {
    return this.services.require('selection');
  }
  get highlight() {
    return this.services.require('highlight');
  }
  get editing() {
    return this.services.require('editing');
  }
  get measure() {
    return this.services.require('measure');
  }
  get history() {
    return this.workspace.services.require('history');
  }
  get operations() {
    return this.workspace.services.require('operations');
  }
  get mutation() {
    return this.workspace.services.require('mutation');
  }
  get attributes() {
    return this.workspace.services.require('attributes');
  }
  getContainer() {
    return this.#container;
  }
  getRenderer() {
    return this.rendering.renderer;
  }
  /** Change geometry detail for this display only. Pass false for full source detail. */
  setGeometryLod(options: { readonly pixelTolerance: number } | false) {
    this.#local.setGeometryLod(options);
    return this;
  }
  /** Suppress consecutive vertices in the same display pixel. */
  setScreenPathFiltering(enabled: boolean) {
    this.#local.setScreenPathFiltering(enabled);
    return this;
  }
  /** Read display counts for an accessible source without exposing native coordinates. */
  geometryStats(sourceId: string) {
    if (!this.hasSource(sourceId)) return;
    return this.#local.geometryStats(sourceId);
  }
  use(entry: PluginEntry) {
    return this.#scope.use(entry);
  }
  on<K extends keyof EmapEvents & string>(name: K, listener: (payload: EmapEvents[K]) => void) {
    return this.#scope.on(name, listener);
  }
  once<K extends keyof EmapEvents & string>(name: K, listener: (payload: EmapEvents[K]) => void) {
    return this.#scope.once(name, listener);
  }
  off<K extends keyof EmapEvents & string>(name: K, listener: (payload: EmapEvents[K]) => void) {
    this.#scope.off(name, listener);
  }

  async can(action: AccessAction, target?: { readonly source: string }) {
    const { caller, data } = this.#binding ?? missing();
    if (action === 'edit' && !this.workspace.services.has('mutation')) return false;
    if (action === 'writeback' && !this.workspace.services.has('persistence')) return false;
    if (target) {
      const record = data.catalog.state.sources.get(target.source);
      if (!record || !caller.readable(target.source)) return false;
      const { type, config } = record.snapshot;
      if (
        (action === 'edit' || action === 'writeback') &&
        (config.readOnly || (type !== 'vector' && type !== 'table'))
      )
        return false;
    }
    return caller.allows(action, target ? [target.source] : undefined);
  }

  addSource(id: string, input: SourceConfig, options?: SourceAddOptions) {
    return this.sources.addSource(id, input, options);
  }
  addSources(entries: readonly SourceEntry[], options?: SourceAddOptions) {
    return this.sources.addSources(entries, options);
  }
  getSource(id: string) {
    return this.sources.getSource(id);
  }
  getSources() {
    return this.sources.getSources();
  }
  hasSource(id: string) {
    return this.sources.hasSource(id);
  }
  removeSource(id: string) {
    return this.sources.removeSource(id);
  }
  getProperties(ref: FeatureRef) {
    return this.sources.getProperties(ref);
  }

  addLayer(layer: LayerSpecification, before?: string) {
    this.#local.layers.add(layer, before);
    return this;
  }
  getLayers() {
    return this.#local.layers.list();
  }
  getLayer(id: string) {
    return this.#local.layers.get(id);
  }
  moveLayer(id: string, before?: string) {
    this.#local.layers.move(id, before);
    return this;
  }
  removeLayer(id: string) {
    this.#local.layers.remove(id);
    return this;
  }
  setLayerVisibility(id: string, visible: boolean) {
    this.#local.layers.update(id, (layer) => {
      layer.layout = { ...layer.layout, visibility: visible ? 'visible' : 'none' };
    });
    return this;
  }
  applyStyle(id: string, spec: LayerSpecification, token?: string) {
    this.#local.layers.update(
      id,
      (layer) => {
        if (spec.type !== layer.type)
          throw new EmapError('INVALID_INPUT', 'A linked style must match the target layer type');
        const identity = {
          id: layer.id,
          source: layer.source,
          ...(layer.type === 'raster' ? {} : { 'source-layer': layer['source-layer'] }),
        };
        for (const field of [
          'filter',
          'layout',
          'paint',
          'label',
          'symbol',
          'icon',
          'pointLod',
          'styleSource',
        ])
          Reflect.deleteProperty(layer, field);
        Object.assign(layer, structuredClone(spec), identity);
      },
      token,
    );
    return this;
  }
  setLayoutProperty(id: string, key: 'visibility', value: 'none' | 'visible') {
    this.#local.layers.update(id, (layer) => {
      layer.layout = { ...layer.layout, [key]: value };
    });
    return this;
  }
  setPaintProperty(id: string, key: string, value: unknown) {
    this.#local.layers.update(id, (layer) => {
      layer.paint = { ...layer.paint, [key]: value };
    });
    return this;
  }
  setFilter(id: string, filter?: StyleExpression) {
    this.#local.layers.update(id, (layer) => {
      if (layer.type === 'raster')
        throw new EmapError('INVALID_INPUT', 'Raster layers have no feature filter');
      if (filter) layer.filter = filter;
      else delete layer.filter;
    });
    return this;
  }
  getFilter(id: string) {
    const layer = this.#local.layers.require(id);
    if (layer.type !== 'raster') return layer.filter;
  }
  setSymbol(id: string, symbol?: SymbolStyle) {
    this.#local.layers.update(id, (layer) => {
      if (layer.type === 'raster')
        throw new EmapError('INVALID_INPUT', 'Raster layers have no symbols');
      if (symbol) layer.symbol = symbol;
      else delete layer.symbol;
    });
    return this;
  }
  setLabel(id: string, label?: LabelOptions) {
    this.#local.layers.update(id, (layer) => {
      if (layer.type === 'raster')
        throw new EmapError('INVALID_INPUT', 'Raster layers have no labels');
      if (label) layer.label = label;
      else delete layer.label;
    });
    return this;
  }
  getCamera() {
    return this.#local.camera.state;
  }
  getCenter() {
    return this.getCamera().center;
  }
  getZoom() {
    return this.#local.camera.zoom;
  }
  getExtent() {
    return this.#local.camera.extent;
  }
  setExtent(extent: Extent) {
    this.#local.camera.setExtent(extent);
    return this;
  }
  fitBounds(extent: Extent) {
    const [xmin, ymin, xmax, ymax] = extent;
    if (xmin > xmax || ymin > ymax) throw new EmapError('INVALID_INPUT', 'Invalid display bounds');
    const span = Math.max(xmax - xmin, ymax - ymin) || 1;
    const dx = xmin === xmax ? span / 2 : 0;
    const dy = ymin === ymax ? span / 2 : 0;
    return this.setExtent([xmin - dx, ymin - dy, xmax + dx, ymax + dy]);
  }
  setInitialExtent(extent?: Extent) {
    this.#local.camera.resetInitial(extent);
    return this;
  }
  resetView() {
    this.#local.camera.reset();
    return this;
  }
  jumpTo(state: CameraState, token?: string) {
    this.#local.camera.jumpTo(state, token);
    return this;
  }
  /** Smoothly travels to an absolute camera state. The duration is in milliseconds. */
  flyTo(state: CameraState, duration?: number, signal?: AbortSignal) {
    this.#local.camera.flyTo(state, duration, signal);
    return this;
  }
  /** Moves a map-local center, pans the map content by CSS pixels or zooms at a fixed pixel. */
  easeTo(options: CameraTransition) {
    this.#local.camera.easeTo(options);
    return this;
  }
  /** Interrupts the current transition at the displayed position. */
  stop() {
    this.#local.camera.stop();
    return this;
  }
  /** Returns null for an unmeasurable or superseded display, including a map closed during reprojection. */
  getScaleMetrics(options?: ScaleOptions) {
    return scaleMetrics(this.#local, options);
  }
  project(x: number, y: number) {
    return this.#local.camera.view.project(x, y);
  }
  unproject(x: number, y: number) {
    return this.#local.camera.view.unproject(x, y);
  }
  resize() {
    this.#local.resize();
    return this;
  }
  getDisplayCRS() {
    return structuredClone(this.#local.camera.crs);
  }
  setDisplayCRS(crs: CRS | string) {
    return this.#local.setDisplayCRS(parseCRS(crs));
  }
  queryRenderedFeatures(pixel: XY, tolerance?: number) {
    return this.#local.query(pixel, tolerance);
  }
  queryFeatures(pixel: XY, tolerance?: number) {
    return this.queryRenderedFeatures(pixel, tolerance);
  }
  readPixel(layerId: string, pixel: XY) {
    return this.#local.readPixel(layerId, pixel);
  }
  canUndo() {
    return this.workspace.services.get('history')?.canUndo() ?? false;
  }
  canRedo() {
    return this.workspace.services.get('history')?.canRedo() ?? false;
  }
  async undoAsync() {
    return this.history.undoAsync();
  }
  async redoAsync() {
    return this.history.redoAsync();
  }

  addControl(control: MapControl, position: ControlPosition = control.position ?? 'top-right') {
    if (!this.#surface || this.#closing)
      throw new EmapError('SERVICE_UNAVAILABLE', 'Map controls require an active map');
    if (!['top-left', 'top-right', 'bottom-left', 'bottom-right'].includes(position))
      throw new EmapError('INVALID_INPUT', 'Unknown control position');
    if (this.#controls.has(control) || this.#attaching.has(control))
      throw new EmapError('RESOURCE_IN_USE', 'Control is already attached');
    this.#attaching.add(control);
    let element: HTMLElement | undefined;
    try {
      element = control.onAdd(this);
      if (this.#closing) throw new EmapError('SERVICE_DISPOSED', 'Map closed during control setup');
      let corner = this.#corners.get(position);
      if (!corner) {
        corner = this.#container.ownerDocument.createElement('div');
        corner.className = 'emap-ctrl-' + position;
        const [y, x] = position.split('-');
        Object.assign(corner.style, {
          position: 'absolute',
          [y]: '10px',
          [x]: '10px',
          display: 'flex',
          flexDirection: y === 'top' ? 'column' : 'column-reverse',
          alignItems: x === 'left' ? 'flex-start' : 'flex-end',
          gap: '6px',
          pointerEvents: 'none',
          zIndex: '3',
        });
        this.#container.appendChild(corner);
        this.#corners.set(position, corner);
      }
      element.style.pointerEvents = 'auto';
      corner.appendChild(element);
      if (this.#closing) throw new EmapError('SERVICE_DISPOSED', 'Map closed during control setup');
      this.#controls.set(control, element);
    } catch (error) {
      if (element) {
        element.remove();
        this.#removeEmptyCorners();
        control.onRemove(this);
      }
      throw error;
    } finally {
      this.#attaching.delete(control);
    }
    return this;
  }
  #removeEmptyCorners() {
    for (const [key, corner] of this.#corners)
      if (!corner.childElementCount) {
        corner.remove();
        this.#corners.delete(key);
      }
  }
  removeControl(control: MapControl) {
    const element = this.#controls.get(control);
    if (element) {
      this.#controls.delete(control);
      try {
        control.onRemove(this);
      } finally {
        element.remove();
        this.#removeEmptyCorners();
      }
    }
    return this;
  }
  #closing?: Promise<void>;
  dispose() {
    if (this.#closing) return this.#closing;
    const closing = Promise.withResolvers<void>();
    this.#closing = closing.promise;
    this.#surface?.camera.stop();
    this.#binding?.caller.close();
    try {
      emitLocal(this.ctx, 'dispose', undefined);
    } finally {
      closing.resolve(this.#scope.dispose());
    }
    return closing.promise;
  }
  remove() {
    return this.dispose();
  }
}
