import type { VectorDataset, XY } from '../../domain/data/dataset';
import type { ChangeImpact } from '../../domain/edit/changes';
import type { PickResult } from '../../domain/data/references';
import type { RasterLeasePool } from '../../domain/raster/dataset';
import { type CRS, CRSDefinitions, equalsCRS, parseCRS } from '../../domain/geo/crs/crs';
import type { CameraState } from '../../domain/snapshots/map';
import { isVisible, type LayerSpecification } from '../../domain/style/specification';
import type { RenderingService, StyleChange, ViewChange } from '../../domain/style/view';
import { EmapError } from '../../shared/emap-error';
import { EventDispatcher } from '../../shared/events';
import { disposeResources } from '../../shared/settle-disposals';
import { projectPositions } from '../data/project';
import type { Box, DatasetSpatialIndex } from '../query/spatial/dataset-index';
import type { MovingGeometry } from '../rendering/scene/vertex-preview';
import type { Scene, SceneLayer } from '../rendering/scene/scene';
import { rasterTransform } from '../rendering/raster/frame';
import { DisplayGeometry } from '../rendering/geometry/display-geometry';
import type { MapPersistence } from '../snapshots/map';
import { visibleCommit, type AccessPolicy, type Caller } from '../workspace/access';
import { type Catalog, type CatalogCommit, conflict, snapshotRef } from '../workspace/catalog';
import { extentOf } from '../workspace/bounds';
import { layerAvailable } from '../workspace/import/availability';
import {
  discardProjection,
  projection,
  type Projection,
  updateProjection,
} from './display-projection';
import { DisplayCamera, crsText } from './camera';
import { LayerStack } from './layers';
import { ToolController } from './tools';

export interface ViewOptions {
  readonly instanceId: string;
  readonly maxInputBytes?: number;
  readonly container: HTMLElement;
  readonly crs?: CRS;
  readonly pixelRatio?: number;
  readonly gpuMeshBudgetBytes?: number;
  readonly autoResize?: boolean;
}

function checkProjection(crs: CRS) {
  if (crs.type === 'unknown') throw new EmapError('CRS_REQUIRED', 'Display requires a known CRS');
  return crs;
}

export class MapSurface extends EventDispatcher {
  readonly layers: LayerStack;
  readonly importedRasters = new WeakSet<RasterLeasePool>();
  readonly camera: DisplayCamera;
  readonly tools = new ToolController();
  readonly #geometry = new DisplayGeometry();
  readonly #cleanup: (() => void)[] = [];
  #projections = new Map<string, Projection>();
  readonly #pending = new Map<string, { dataset: VectorDataset }>();
  #scene?: Scene;
  #vertexPaint?: { commit: CatalogCommit; apply: () => boolean };
  #painted?: CatalogCommit;
  #frame?: number;
  #resizePending = false;
  #pixelRatio: number;
  #frameNumber = 0;
  #projectionBuilds = 0;
  #damage?: Box;
  #pixelRevision = 0;
  #cpuSubmitMs?: number;
  #dirty = true;
  #interacting = false;
  #closed = false;
  #displayRevision = 0;
  #fixedCRS: boolean;
  constructor(
    readonly options: ViewOptions,
    readonly catalog: Catalog,
    readonly access: AccessPolicy,
    readonly caller: Caller,
  ) {
    super();
    this.layers = new LayerStack(catalog, caller, options.instanceId);
    const { container, crs, pixelRatio } = options;
    this.#pixelRatio = this.deviceScale();
    if (pixelRatio !== undefined && (!Number.isFinite(pixelRatio) || pixelRatio <= 0))
      throw new EmapError('INVALID_INPUT', 'Expected a positive pixel ratio');
    this.#fixedCRS = !!(crs ?? catalog.state.crs);
    this.camera = new DisplayCamera(
      checkProjection(crs ?? catalog.state.crs ?? parseCRS(CRSDefinitions.WGS84)),
      container.clientWidth,
      container.clientHeight,
      container,
    );
    this.camera.on<ViewChange>('move', (event) => {
      this.#pixelRevision++;
      this.requestRender();
      this.fire('move', event);
    });
    this.camera.on('resize', (event) => {
      this.#pixelRevision++;
      this.fire('resize', event);
    });
    this.layers.on<StyleChange>('style', (event) => {
      this.#pixelRevision++;
      this.requestRender();
      this.fire('style', event);
    });
    this.layers.on('replace', () => {
      this.#pixelRevision++;
      this.requestRender();
    });
    this.tools.on('change', (event) => this.fire('tool', { active: event.active }));
    const commit = (change: CatalogCommit) => {
      if (!this.#fixedCRS && catalog.state.crs) {
        this.#fixedCRS = true;
        const target = catalog.state.crs;
        if (!equalsCRS(this.camera.crs, target)) this.camera.setCRS(target, this.camera.state);
      }
      const dirty = this.applyChanges(change);
      const visible = visibleCommit(change, caller);
      if (visible && change.publication.sources?.size) this.fire('sources');
      if (
        (!visible ||
          (change.publication.initiator !== caller.initiator && !this.affected(visible.impact))) &&
        !change.publication.detach?.some((ref) => ref.instanceId === options.instanceId)
      ) {
        if (!this.#dirty && this.#scene && !this.#scene.retainUnchangedLayers(change))
          this.requestRender();
        if (visible) this.fire('datachange', visible);
        return;
      }
      const paint = this.#vertexPaint;
      this.#damage = this.#dirty ? undefined : dirty;
      this.#vertexPaint = undefined;
      this.#painted = undefined;
      // The dispatcher wraps the event. The plan and resulting state retain identity.
      if (
        !this.#dirty &&
        paint?.commit.after === change.after &&
        paint.commit.publication === change.publication
      ) {
        this.#dirty = true;
        try {
          if (paint.apply()) this.#painted = change;
        } catch (error) {
          this.fire('error', { error });
        }
      }
      this.scheduleRender();
      if (visible) {
        this.fire('datachange', visible);
        this.fire('commit', visible);
      }
    };
    const invalidate = () => {
      this.#displayRevision++;
      this.tools.cancel();
      if (this.#scene) this.#scene.canvas.style.visibility = 'hidden';
      this.dropProjections();
      this.requestRender();
      this.fire('access-changed');
    };
    const refresh = () => {
      this.requestRender();
      this.fire('access-changed');
      this.fire('sources');
    };
    const availability = ({ id }: { id: string }) => {
      for (const spec of this.layers.readable()) {
        const source = catalog.state.sources.get(spec.source);
        if (
          !source?.resources?.locators.some(
            (locator) => locator.connectionId === id && locator.mode === 'linked',
          )
        )
          continue;
        this.#displayRevision++;
        this.requestRender();
        this.fire('sources');
        return;
      }
    };
    catalog.on<{ id: string }>('availability', availability);
    catalog.on<CatalogCommit>('commit', commit);
    access.on('invalidate', invalidate).on('refresh', refresh);
    this.#cleanup.push(
      catalog.bind(this.layers),
      () => catalog.off<CatalogCommit>('commit', commit),
      () => catalog.off<{ id: string }>('availability', availability),
      () => access.off('invalidate', invalidate).off('refresh', refresh),
    );
    if (options.autoResize !== false) this.observeSize();
  }
  private affected(impact: ChangeImpact) {
    for (const layer of this.layers.readable()) {
      if (!impact.sourceIds.includes(layer.source)) continue;
      if (
        layer.type === 'raster' ||
        !layer['source-layer'] ||
        !impact.dataLayerIds.length ||
        impact.dataLayerIds.includes(layer['source-layer'])
      )
        return true;
    }
    return false;
  }
  private deviceScale() {
    const { container, pixelRatio } = this.options;
    return pixelRatio ?? container.ownerDocument.defaultView?.devicePixelRatio ?? 1;
  }
  private observeSize() {
    const { container, pixelRatio } = this.options;
    const view = container.ownerDocument.defaultView;
    const schedule = () => {
      if (this.#closed) return;
      this.#resizePending = true;
      this.requestRender();
    };
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(schedule);
      observer.observe(container);
      this.#cleanup.push(() => observer.disconnect());
    }
    if (!view) return;
    view.addEventListener('resize', schedule);
    this.#cleanup.push(() => view.removeEventListener('resize', schedule));
    if (pixelRatio !== undefined || !view.matchMedia) return;
    let query: MediaQueryList;
    const changed = () => {
      query.removeEventListener('change', changed);
      listen();
      schedule();
    };
    const listen = () => {
      query = view.matchMedia(`(resolution: ${this.deviceScale()}dppx)`);
      query.addEventListener('change', changed);
    };
    listen();
    this.#cleanup.push(() => query.removeEventListener('change', changed));
  }

  get scene() {
    if (!this.#scene) throw new EmapError('SERVICE_UNAVAILABLE', 'A rendering plugin is required');
    return this.#scene;
  }
  install(scene: Scene): RenderingService {
    if (this.#scene) throw new EmapError('RESOURCE_IN_USE', 'A surface already has a renderer');
    this.#scene = scene;
    this.requestRender();
    return {
      renderer: scene.renderer,
      requestRender: () => this.requestRender(),
      stats: () => {
        const stats = structuredClone(scene.stats());
        return {
          ...stats,
          pending: stats.pending + this.#pending.size + Number(this.#frame !== undefined),
          cpuSubmitMs: this.#cpuSubmitMs,
          projectionBuilds: this.#projectionBuilds,
        };
      },
      enableTiming: (enabled) => scene.enableTiming(enabled),
      recoverDevice: async () => {
        const before = scene.canvas;
        await scene.recoverDevice();
        if (!this.#closed && before !== scene.canvas) this.fire('device');
      },
      probeCompletion: async () => {
        const pending = scene.probeCompletion();
        if (!pending) return;
        const { probe, signal } = pending;
        const start = performance.now();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let delay = 1;
        let wake: () => void;
        const cancel = () => wake();
        signal.addEventListener('abort', cancel, { once: true });
        try {
          while (!signal.aborted && !this.#closed && this.#scene === scene) {
            const remaining = 5000 - (performance.now() - start);
            if (remaining <= 0) return;
            const status = probe.poll();
            if (status === 'complete') return performance.now() - start;
            if (status === 'unavailable') return;
            await new Promise<void>((resolve) => {
              wake = resolve;
              timer = setTimeout(resolve, probe.submitted ? remaining : Math.min(delay, remaining));
              void probe.submitted?.then(resolve, resolve);
            });
            clearTimeout(timer);
            delay = Math.min(delay * 2, 8);
          }
        } finally {
          clearTimeout(timer);
          signal.removeEventListener('abort', cancel);
          probe.dispose();
        }
      },
    };
  }
  uninstall(scene: Scene) {
    this.#vertexPaint = undefined;
    this.#painted = undefined;
    if (this.#scene === scene) this.#scene = undefined;
    scene.dispose();
  }
  resize() {
    if (this.#closed) return;
    this.#resizePending = false;
    const { container } = this.options;
    const width = container.clientWidth;
    const height = container.clientHeight;
    const ratio = this.deviceScale();
    const scaleChanged = this.#pixelRatio !== ratio;
    this.#pixelRatio = ratio;
    if (this.camera.resize(width, height)) return;
    if (scaleChanged && width > 0 && height > 0) {
      this.#pixelRevision++;
      this.fire('resize', { width, height });
    }
    this.requestRender();
  }
  get canPaintVertex() {
    return (
      this.#scene?.renderer === 'canvas2d' &&
      typeof Path2D !== 'undefined' &&
      !this.#dirty &&
      !this.#closed &&
      !this.#geometry.active &&
      !this.#interacting
    );
  }
  prepareVertexPaint(commit?: CatalogCommit) {
    this.#vertexPaint = undefined;
    if (!commit || !this.canPaintVertex || this.catalog.state !== commit.before || !this.#scene)
      return;
    try {
      const apply = this.#scene.prepareVertexPaint(commit);
      if (apply) this.#vertexPaint = { commit, apply };
    } catch (error) {
      this.fire('error', { error });
    }
  }
  requestRender(reason?: 'geometry') {
    this.#damage = undefined;
    this.#vertexPaint = undefined;
    this.#painted = undefined;
    this.scheduleRender(reason);
  }
  private scheduleRender(reason?: 'geometry') {
    // Replacing a temporary mesh does not invalidate the hits of the displayed revision.
    if (reason !== 'geometry') this.#dirty = true;
    if (this.#frame !== undefined || this.#closed || !this.#scene) return;
    this.#frame = requestAnimationFrame(() => {
      try {
        try {
          if (
            this.#resizePending ||
            (this.options.autoResize !== false && this.#pixelRatio !== this.deviceScale())
          )
            this.resize();
        } finally {
          this.#frame = undefined;
        }
        if (!this.#closed && this.#scene) this.draw(this.#scene);
      } catch (error) {
        this.fire('error', { error });
      }
    });
  }
  get interacting() {
    return this.#interacting;
  }
  beginInteraction() {
    if (this.#closed || this.#interacting) return;
    this.#interacting = true;
    this.fire('interactionstart');
  }
  endInteraction() {
    if (!this.#interacting) return;
    this.#interacting = false;
    if (this.#closed) return;
    this.fire('interactionend');
    this.requestRender();
  }

  private evict(id: string) {
    const cached = this.#projections.get(id);
    if (cached) discardProjection(cached);
    this.#projections.delete(id);
    this.#pending.delete(id);
  }
  private applyChanges(change: CatalogCommit): Box | undefined {
    if (
      !this.#projections.size &&
      !this.#pending.size &&
      (this.#scene?.renderer !== 'canvas2d' || this.#vertexPaint)
    )
      return;
    const { impact } = change.receipt;
    let partial =
      !this.#dirty &&
      !this.#geometry.active &&
      !this.#interacting &&
      impact.changed.length === 1 &&
      impact.changed[0] === 'geometry';
    let box: Box | undefined;
    for (const { datasetId: id, before, after, fullRefresh } of impact.datasets) {
      let a = before?.bounds,
        b = after?.bounds;
      const old = this.#projections.get(id);
      if (old || this.#pending.has(id)) {
        const write = change.publication.datasets.get(id);
        let next: Projection | undefined;
        try {
          if (old && write && old.source === change.before.datasets.get(id)?.dataset)
            next = updateProjection(old, write, this.catalog);
        } catch (error) {
          this.fire('error', { error });
        }
        if (!next || !old) {
          this.evict(id);
          partial = false;
          continue;
        }
        this.#projections.set(id, next);
        if (!partial) continue;
        const rows = write?.spatial?.rows;
        // Measure actual projected vertices. Projecting just two corners is unsafe for nonlinear CRSs.
        const bounds = (view: Projection) =>
          extentOf(
            impact.sourceIds.flatMap((source) => view.layers.list(source)),
            rows,
          );
        a = bounds(old);
        b = bounds(next);
      } else if (
        !before ||
        !after ||
        !equalsCRS(before.crs, this.camera.crs) ||
        !equalsCRS(after.crs, this.camera.crs)
      )
        partial = false;
      if (!a || !b || fullRefresh) partial = false;
      if (!partial || !a || !b) continue;
      box = [
        Math.min(box?.[0] ?? Infinity, a[0], b[0]),
        Math.min(box?.[1] ?? Infinity, a[1], b[1]),
        Math.max(box?.[2] ?? -Infinity, a[2], b[2]),
        Math.max(box?.[3] ?? -Infinity, a[3], b[3]),
      ];
    }
    return partial ? box : undefined;
  }
  private dropProjections() {
    for (const id of this.#projections.keys()) this.evict(id);
    this.#pending.clear();
  }
  private scheduleProjection(dataset: VectorDataset) {
    if (this.#pending.get(dataset.id)?.dataset === dataset) return;
    const signal = this.caller.signal;
    const job = { dataset };
    this.#pending.set(dataset.id, job);
    void projection(dataset, this.camera.crs, signal, this.catalog).then(
      (value) => {
        if (this.#closed || signal.aborted || this.#pending.get(dataset.id) !== job) {
          discardProjection(value);
          return;
        }
        this.#pending.delete(dataset.id);
        this.#projectionBuilds++;
        this.#projections.set(dataset.id, value);
        this.requestRender();
      },
      (error: unknown) => {
        if (signal.aborted || this.#pending.get(dataset.id) !== job) return;
        this.#pending.delete(dataset.id);
        this.fire('error', { error });
      },
    );
  }
  setGeometryLod(options: { readonly pixelTolerance: number } | false) {
    this.#geometry.setLod(options);
    this.requestRender();
  }
  setScreenPathFiltering(enabled: boolean) {
    this.#geometry.setScreenFiltering(enabled);
    this.requestRender();
  }
  private displaySelection(index: DatasetSpatialIndex) {
    const { view, extent } = this.camera;
    return this.#geometry.resolve(index, { box: extent, width: view.width, height: view.height });
  }
  geometryStats(sourceId: string) {
    this.caller.assertRead(sourceId);
    const record = this.catalog.state.layers.list(sourceId)[0];
    if (!record) return;
    const display = this.displayOf(record.dataset);
    const index =
      display === record.dataset
        ? this.catalog.index(display)
        : this.#projections.get(record.dataset.id)!.index;
    return this.displaySelection(index).display;
  }
  private frameLayers() {
    const { layers, sources } = this.catalog.state;
    const entries: SceneLayer[] = [];
    for (const spec of this.layers.readable()) {
      if (!isVisible(spec)) continue;
      const source = sources.get(spec.source);
      if (!source || !layerAvailable(source, spec['source-layer'])) continue;
      const { tiles, options } = source.snapshot.config;
      if (
        tiles &&
        (source.snapshot.type === 'raster-tile' || source.snapshot.type === 'vector-tile')
      ) {
        const { tileSize, minzoom, maxzoom, scheme } = options ?? {};
        if (
          (tileSize !== undefined && typeof tileSize !== 'number') ||
          (minzoom !== undefined && typeof minzoom !== 'number') ||
          (maxzoom !== undefined && typeof maxzoom !== 'number') ||
          (scheme !== undefined && scheme !== 'xyz' && scheme !== 'tms')
        )
          throw new EmapError('INVALID_INPUT', 'Invalid tile pyramid options');
        entries.push({
          spec,
          tiles,
          tileSize,
          minzoom,
          maxzoom,
          scheme,
          generation: source.generation,
        });
        continue;
      }
      if (spec.type === 'raster') {
        if (source.raster) entries.push({ spec, pool: source.raster });
        continue;
      }
      if (source.snapshot.type === 'vector-tile') continue;
      const { layer, dataset } = layers.resolve(spec.source, spec['source-layer']);
      if (!dataset.info.crs || equalsCRS(dataset.info.crs, this.camera.crs))
        entries.push({ spec, layer, index: this.catalog.index(dataset) });
      else {
        const display = this.#projections.get(dataset.id);
        if (display?.source === dataset)
          entries.push({
            spec,
            layer: display.layers.exact(spec.source, layer.id).layer,
            index: display.index,
          });
        else this.scheduleProjection(dataset);
      }
    }
    if (this.#geometry.active)
      for (const entry of entries) {
        if (!('index' in entry) || entry.layer.geometry_type === 'point') continue;
        const { omitted, geometryGeneration } = this.displaySelection(entry.index);
        entry.omitted = omitted;
        entry.geometryGeneration = geometryGeneration;
      }
    return entries;
  }
  displayOf(dataset: VectorDataset) {
    if (!dataset.info.crs || equalsCRS(dataset.info.crs, this.camera.crs)) return dataset;
    const display = this.#projections.get(dataset.id);
    if (display?.source !== dataset)
      throw new EmapError('RESOURCE_UNAVAILABLE', 'Projected geometry is pending');
    return display.index.dataset;
  }

  private draw(scene: Scene) {
    const painted = this.#painted;
    this.#painted = undefined;
    const damage = this.#damage;
    this.#damage = undefined;
    const { view, extent, zoom, crs } = this.camera;
    const { container } = this.options;
    if (!container.clientWidth || !container.clientHeight) return;
    const started = performance.now();
    const frame = {
      box: extent,
      interacting: this.#interacting,
      width: view.width,
      height: view.height,
      zoom,
      crs: crsText(crs),
      pixelRatio: this.deviceScale(),
      layers: this.frameLayers(),
      damage,
    };
    const submitted = scene.render(
      frame,
      painted?.after === this.catalog.state ? painted : undefined,
    );
    if (!submitted) return;
    this.#cpuSubmitMs = performance.now() - started;
    this.#dirty = false;
    scene.canvas.style.visibility = '';
    this.fire('render', { frame: ++this.#frameNumber });
  }

  *searchVisible(box: Box, preview?: MovingGeometry) {
    if (this.#dirty || this.#closed) return;
    for (const hit of this.scene.searchVisible(box, preview)) {
      const source = this.catalog.state.sources.get(hit.layer.sourceId);
      if (
        source &&
        this.caller.readable(hit.layer.sourceId) &&
        layerAvailable(source, hit.layer.id)
      )
        yield hit;
    }
  }

  query(pixel: readonly [number, number], tolerance = 4): PickResult[] {
    if (this.#dirty || this.#closed) return [];
    const { layers, datasets } = this.catalog.state;
    const results: PickResult[] = [];
    for (const hit of this.scene.queryPixel(pixel[0], pixel[1], tolerance)) {
      const { sourceId, dataLayerId, row, arcId, offset, pointIndex } = hit;
      const source = this.catalog.state.sources.get(sourceId);
      if (!source || !this.caller.readable(sourceId) || !layerAvailable(source, dataLayerId))
        continue;
      const { layer, dataset } = layers.exact(sourceId, dataLayerId);
      const revision = datasets.get(dataset.id);
      if (!revision) continue;
      const { generation, datasetId, topologyRevision, geometryRevision } = revision;
      const feature = { sourceId, dataLayerId, featureId: layer.featureIds[row] };
      const vertex =
        arcId !== undefined && offset !== undefined
          ? { datasetId, generation, topologyRevision, arcId, offset }
          : pointIndex !== undefined
            ? { feature, snapshot: snapshotRef(revision), geometryRevision, pointIndex }
            : undefined;
      results.push({
        kind: 'vector',
        layer: { instanceId: this.options.instanceId, layerId: hit.layerId },
        feature,
        vertex,
      });
    }
    return results;
  }
  async readPixel(layerId: string, pixel: XY): Promise<PickResult | undefined> {
    const spec = this.layers.require(layerId);
    if (spec.type !== 'raster' || !isVisible(spec)) return;
    const record = this.catalog.state.sources.get(spec.source);
    if (!record?.raster || (record.resources && !record.resources.available)) return;
    const signal = this.caller.signal;
    const position = this.camera.view.unproject(...pixel);
    const revision = this.#pixelRevision;
    const sample = await this.scene.readPixel(
      record.raster,
      ...position,
      crsText(this.camera.crs),
      signal,
    );
    this.caller.checkpoint(signal);
    if (
      this.#pixelRevision !== revision ||
      this.catalog.state.sources.get(spec.source) !== record ||
      this.layers.get(layerId)?.source !== spec.source
    )
      conflict();
    if (sample)
      return {
        kind: 'raster',
        sourceId: spec.source,
        layer: { instanceId: this.options.instanceId, layerId },
        ...sample,
      };
  }

  async setDisplayCRS(
    target: CRS,
    camera?: CameraState,
    layers?: readonly LayerSpecification[],
    check?: () => void,
  ) {
    const next = checkProjection(parseCRS(target));
    const signal = this.caller.signal;
    const version = ++this.#displayRevision;
    const viewRevision = this.#pixelRevision;
    const base = this.catalog.state;
    const staged = new Map<string, Projection>();
    const current = this.camera.crs;
    let nextCamera = camera ?? this.camera.state;
    try {
      if (!equalsCRS(current, next) && !camera) {
        const { center, scale } = nextCamera;
        const [a, b] = await projectPositions(
          current,
          next,
          [center, [center[0] + 1 / scale, center[1]]],
          signal,
          this.catalog.adapters,
        );
        nextCamera = { center: a, scale: 1 / Math.hypot(b[0] - a[0], b[1] - a[1]) };
      }
      if (
        !Number.isFinite(nextCamera.scale) ||
        nextCamera.scale <= 0 ||
        !nextCamera.center.every(Number.isFinite)
      )
        throw new EmapError('UNSUPPORTED_CRS', 'Invalid projected camera');
      for (const spec of layers ?? this.layers.readable()) {
        const source = base.sources.get(spec.source);
        if (source?.snapshot.type === 'vector-tile' || source?.snapshot.type === 'raster-tile') {
          rasterTransform(crsText(next), 'EPSG:3857');
          continue;
        }
        if (spec.type === 'raster') {
          if (source?.raster) rasterTransform(crsText(next), source.raster.source.metadata.crs);
          continue;
        }
        const { dataset } = base.layers.resolve(spec.source, spec['source-layer']);
        if (!dataset.info.crs || equalsCRS(dataset.info.crs, next) || staged.has(dataset.id))
          continue;
        staged.set(dataset.id, await projection(dataset, next, signal, this.catalog));
      }
      this.caller.checkpoint(signal);
      if (
        version !== this.#displayRevision ||
        this.#pixelRevision !== viewRevision ||
        this.catalog.state !== base
      )
        conflict();
      check?.();
      if (layers) this.layers.replace(layers);
    } catch (error) {
      for (const item of staged.values()) discardProjection(item);
      throw error;
    }
    this.dropProjections();
    this.#projections = staged;
    this.#projectionBuilds += staged.size;
    this.#fixedCRS = true;
    this.camera.setCRS(next, nextCamera);
    this.fire('crs', {
      camera: this.camera.state,
      extent: this.camera.extent,
      crs: structuredClone(next),
    });
  }
  persistence(): MapPersistence {
    return {
      read: () => ({ crs: this.camera.crs, camera: this.camera.state, layers: this.layers.list() }),
      validate: (layer) => {
        this.layers.resolve(layer);
      },
      restore: (state, check) => this.setDisplayCRS(state.crs, state.camera, state.layers, check),
    };
  }
  dispose() {
    if (this.#closed) return;
    this.#closed = true;
    this.#vertexPaint = undefined;
    this.#painted = undefined;
    this.#displayRevision++;
    if (this.#frame !== undefined) cancelAnimationFrame(this.#frame);
    const scene = this.#scene;
    this.#scene = undefined;
    disposeResources([
      () => this.camera.stop(),
      () => this.tools.dispose(),
      () => this.dropProjections(),
      ...this.#cleanup.splice(0),
      () => scene?.dispose(),
    ]);
  }
}
