import { settleDisposals } from '../../../shared/settle-disposals';
import { awaitWithSignal } from '../../../shared/await-with-signal';
import { PointIconImages } from '../../rendering/icons/images';
import { BoundLabelManager, type LabelBinding } from '../../rendering/labels/manager';
import { SdfLabelAtlas } from '../../rendering/labels/atlas';
import { MeasurementText } from '../../rendering/measurement-text';
import { DEFAULT_FONT_STACK, validateFontStack } from '../../map/label';
import { GlyphStore, type GlyphSource } from '../../../integrations/glyphs/glyph-store';
import type { RenderPass, RenderFrame } from '../../../runtime/services/contracts/render-pass';
import { EventDispatcher } from '../../core/events';
import { relativeAffineDelta, type AffineTransform } from '../../../domain/geo/transform';
import type { PointLodPick } from '../../map/feature-query';
import { resolveStyleLayer } from '../../map/layer-registry';
import { renderLayers } from '../../map/layer-renderer';
import { StyleResolver } from '../../map/style-resolver';
import { type AffineDelta, type RenderAction, type RenderRequest } from '../../map/types';
import { planCanvasDirtyRegion, type CanvasDirtyRegion } from '../../rendering/canvas-dirty-region';
import {
  MAX_DRAG_PIXELS,
  patchPadding,
  VertexDragPatch,
  type PatchLayer,
} from '../../rendering/vertex-drag-patch';
import type { VertexDragRegion } from '../../rendering/vertex-drag-region';
import { EditOverlayRenderer } from '../../rendering/edit-overlay-renderer';
import { type EditPainter } from '../../rendering/painter';
import { pointLodForPainter } from '../../rendering/point-lod';
import {
  RenderScheduler,
  SLOW_FRAME_MS,
  type RenderSnapshot,
} from '../../rendering/render-scheduler';
import {
  checkedSourceOrder,
  sourceRenderBlocks,
  type RenderPassStage,
} from '../../rendering/source-order';
import { getLayerId } from '../../../domain/source/layer-utils';
import type {
  ArcCollection,
  MapshaperLayer,
  PathShape,
} from '../../../shared/types/mapshaper-types';
import type { CacheContract as WorkspaceCache } from '../../../runtime/services/contracts/cache';
import type { DocumentContract as WorkspaceDocument } from '../../../runtime/services/contracts/document';
import type { EditStateContract as EditStateServiceImpl } from '../../../runtime/services/contracts/edit-state';
import type { LayerContract as LayerServiceImpl } from '../../../runtime/services/contracts/layers';
import type { PainterFactoryContract as PainterFactory } from '../../../runtime/services/contracts/painter-factory';
import type { SurfaceContract as SurfaceServiceImpl } from '../../../runtime/services/contracts/surface';
import type { ViewContract as ViewServiceImpl } from '../../../runtime/services/contracts/view';

interface Dependencies {
  glyphs?: string;
  defaultFontStack?: readonly string[];
  cache: Pick<WorkspaceCache, '_featureQuery' | '_getLayerArcIds'>;
  document: Pick<
    WorkspaceDocument,
    '_highlightManager' | '_removed' | '_selection' | '_sources' | 'layers'
  >;
  editState: Pick<EditStateServiceImpl, '_editState'>;
  events: EventDispatcher;
  layers: Pick<
    LayerServiceImpl,
    '_featureMaskForPick' | '_filterResolver' | '_getEffectiveLayers' | '_getVisibleLayerKeys'
  >;
  painterFactory: Pick<PainterFactory, 'create'>;
  signal: AbortSignal;
  surface: Pick<SurfaceServiceImpl, '_canvasContainer' | '_container'>;
  view: Pick<ViewServiceImpl, '_viewport'>;
}

// Give normal geometry preparation time to replace the committed frame, but not forever.
const VERTEX_HANDOFF_MS = 1000;

export class CanvasRenderService {
  private _disposed = false;
  get backend() {
    return this._painter?.backend ?? null;
  }
  private _labels: BoundLabelManager | null = null;
  private readonly _glyphs: GlyphStore;
  private readonly _fontStack: readonly string[];
  private _measurementText?: MeasurementText;

  setStyleGlyphs(source?: GlyphSource): void {
    if (this._disposed) return;
    const previous = this._glyphs.generation;
    const mapGlyphs = this.deps.glyphs === undefined ? undefined : { url: this.deps.glyphs };
    try {
      this._glyphs.setSource(source ?? mapGlyphs);
    } catch (error) {
      // A third-party style may reference a protocol the native glyph reader does not support.
      this._glyphs.setSource(mapGlyphs);
      this.deps.events.fire('error', { error });
    }
    if (this._glyphs.generation === previous) return;
    this._retireLabels();
    this._painter?.clearLabels?.();
    this._overlayPainter?.clearLabels?.();
    this._measurementText?.dispose();
    this._measurementText = undefined;
    this._scheduleRender();
  }

  private _newLabelAtlas(): SdfLabelAtlas {
    return new SdfLabelAtlas(
      this._glyphs,
      this._fontStack,
      this._canvas?.ownerDocument ?? globalThis.document,
    );
  }
  private _initialRenderRequested = false;
  private _icons: PointIconImages | null = null;
  private readonly _passes = new Map<RenderPass, RenderPassStage>();
  private readonly _diagnosticFrames = new Map<number, (() => void) | undefined>();
  private readonly _styleResolver = new StyleResolver({
    onWarn: (warn) => this._deferDiagnostic(() => this.deps.events.fire('warning', warn)),
  });
  private _sourceOrder: string[] = [];

  setSourceOrder(order: readonly string[]): void {
    const next = checkedSourceOrder(order);
    if (
      next.length === this._sourceOrder.length &&
      next.every((id, i) => id === this._sourceOrder[i])
    )
      return;
    this._sourceOrder = next;
    this._scheduleRender();
  }

  getSourceOrder(): readonly string[] {
    return [...this._sourceOrder];
  }

  registerPass(pass: RenderPass, stage: RenderPassStage = 'before-layers'): () => void {
    const checkedStage =
      typeof stage === 'object' ? { sourceId: checkedSourceOrder([stage.sourceId])[0] } : stage;
    if (this._passes.has(pass)) throw new Error('Render pass is already registered');
    this._passes.set(pass, checkedStage);
    this._scheduleRender();
    return () => {
      if (this._passes.delete(pass)) this._scheduleRender();
    };
  }

  private _renderPasses(stage: 'before-layers' | 'after-layers'): void {
    if (!this._passes.size) return;
    const viewport = this.deps.view._viewport;
    const frame: RenderFrame = {
      transform: viewport.transform.clone(),
      width: viewport.width,
      height: viewport.height,
      pixelRatio: window.devicePixelRatio || 1,
      painter: this._painter,
    };
    for (const [pass, position] of this._passes) {
      if (position !== stage) continue;
      this._renderPass(pass, frame);
    }
  }

  private _deferDiagnostic = (notify: () => void, onCancel?: () => void): void => {
    if (this._disposed || this.deps.signal.aborted) {
      onCancel?.();
      return;
    }
    const id = requestAnimationFrame(() => {
      if (!this._diagnosticFrames.delete(id)) return;
      if (this._disposed || this.deps.signal.aborted) onCancel?.();
      else notify();
    });
    this._diagnosticFrames.set(id, onCancel);
  };

  private _renderPass(pass: RenderPass, frame: RenderFrame): void {
    const report = (error: unknown) =>
      this._deferDiagnostic(() => this.deps.events.fire('error', { error }));
    this._painter.setRenderPassErrorHandler?.(report);
    try {
      pass(frame);
    } catch (error) {
      report(error);
    } finally {
      this._painter.setRenderPassErrorHandler?.(null);
    }
  }

  beginNavigation(): void {
    this._trailingDrag = undefined;
    this._retireVertexSnapshot();
    this._ensureNavSnapshot();
  }
  updateNavigation(): void {
    this._scheduleRender('nav', this._computeNavDelta());
  }
  endNavigation(): void {
    this._endNavGesture();
  }
  settleNavigation(delay: number): void {
    if (this._wheelSettleTimer !== null) clearTimeout(this._wheelSettleTimer);
    this._wheelSettleTimer = setTimeout(() => {
      this._wheelSettleTimer = null;
      this._endNavGesture();
    }, delay);
  }
  cancelNavigation(): void {
    const wasNavigating = this._navSnapshotTransform !== null;
    if (this._wheelSettleTimer !== null) clearTimeout(this._wheelSettleTimer);
    this._wheelSettleTimer = null;
    this._navSnapshotTransform = null;
    this._clearFastTransform();
    this._painter?.setInteracting?.(false);
    if (wasNavigating) this.deps.events.fire('interactionend');
    this._scheduleRender();
  }

  _canvas!: HTMLCanvasElement;

  _painter!: EditPainter;

  _overlayPainter!: EditPainter;

  _editOverlay!: EditOverlayRenderer;

  _overlayPainted = false;

  _overlayPending = false;

  _scheduler!: RenderScheduler;

  _pendingRender = 0;

  private _dirtyBounds: readonly [number, number, number, number] | null = null;

  _rafId = 0;

  _pendingAction: RenderAction = 'redraw';

  _pendingNavDelta: AffineDelta | null = null;

  _pendingRedrawIsSettle = false;

  _navSnapshotTransform: { mx: number; my: number; bx: number; by: number } | null = null;

  private _paintedTransform: { mx: number; my: number; bx: number; by: number } | null = null;

  _wheelSettleTimer: number | NodeJS.Timeout | null = null;

  static readonly _WHEEL_SETTLE_MS = 250;

  _ensureNavSnapshot(): void {
    if (this._navSnapshotTransform) return;
    const t = this._paintedTransform ?? this.deps.view._viewport.transform;
    this._painter?.cancelFrame?.();
    this._navSnapshotTransform = { mx: t.mx, my: t.my, bx: t.bx, by: t.by };
    this._painter?.setInteracting?.(true);
    this.deps.events.fire('interactionstart');
  }

  _computeNavDelta(): AffineDelta {
    const snap = this._navSnapshotTransform;
    if (!snap) return { tx: 0, ty: 0, sx: 1, sy: 1 };
    return relativeAffineDelta(snap, this.deps.view._viewport.transform);
  }

  _endNavGesture(): void {
    const hasPendingNav = this._pendingAction === 'nav' && this._pendingRender > 0;
    const refreshLabels = this._navSnapshotTransform !== null && this._labels !== null;
    this._navSnapshotTransform = null;
    if (this._wheelSettleTimer !== null) {
      clearTimeout(this._wheelSettleTimer);
      this._wheelSettleTimer = null;
    }
    this._painter?.setInteracting?.(false);
    this._scheduler.notifyInteractionEnd(hasPendingNav);
    if (refreshLabels || this._painter?.frameComplete === false)
      this._scheduleRender('redraw', undefined, true);
    this.deps.events.fire('interactionend');
  }

  _updateSize(): void {
    this._trailingDrag = undefined;
    this._retireVertexSnapshot();
    const width = this.deps.surface._container.clientWidth;
    const height = this.deps.surface._container.clientHeight;
    this.deps.view._viewport.updateSize(width, height);
    this._painter.setPixelRatio(window.devicePixelRatio || 1);
    this._overlayPainter.setPixelRatio(window.devicePixelRatio || 1);
    this._painter.resize(width, height);
    this._overlayPainter.resize(width, height);
  }

  _scheduleRender(
    action: RenderAction = 'redraw',
    navDelta?: AffineDelta,
    settleRedraw = false,
    dirtyBounds?: readonly [number, number, number, number],
  ): void {
    this._retireVertexSnapshot();
    this._queueRender(action, navDelta, settleRedraw, dirtyBounds);
  }

  private _queueRender(
    action: RenderAction = 'redraw',
    navDelta?: AffineDelta,
    settleRedraw = false,
    dirtyBounds?: readonly [number, number, number, number],
  ): void {
    if (this._disposed || this.deps.document._removed || this.deps.signal.aborted) return;
    this._dirtyBounds =
      dirtyBounds &&
      !this._pendingRender &&
      !this._navSnapshotTransform &&
      this._painter?.frameComplete !== false &&
      !this._canvas?.style.transform
        ? dirtyBounds
        : null;
    this._painter?.cancelFrame?.();
    const hadPendingRender = this._pendingRender > 0;
    this._pendingRender++;
    if (!hadPendingRender) {
      this._pendingAction = action;
      this._pendingNavDelta = navDelta ? { ...navDelta } : null;
      this._pendingRedrawIsSettle = action === 'redraw' && settleRedraw;
    } else if (
      this._pendingAction === 'redraw' &&
      action === 'nav' &&
      navDelta &&
      this._pendingRedrawIsSettle &&
      this._scheduler.fastActive
    ) {
      this._pendingAction = 'nav';
      this._pendingNavDelta = { ...navDelta };
      this._pendingRedrawIsSettle = false;
    } else if (this._pendingAction === 'redraw' || action === 'redraw') {
      this._pendingAction = 'redraw';
      this._pendingNavDelta = null;
      this._pendingRedrawIsSettle = action === 'redraw' && settleRedraw;
    } else {
      this._pendingAction = 'nav';
      if (navDelta) this._pendingNavDelta = { ...navDelta };
      this._pendingRedrawIsSettle = false;
    }
    if (this._rafId === 0) {
      this._rafId = requestAnimationFrame(() => this._doRender());
    }
  }

  private _schedulePreparedRender(): void {
    if (this._disposed) return;
    if (this._navSnapshotTransform && this._scheduler.fastActive) return;
    if (this._vertexRegion?.phase === 'committed') this._queueRender();
    else this._scheduleRender();
  }

  _scheduleOverlayRender(): void {
    if (this._disposed || this.deps.document._removed || this.deps.signal.aborted) return;
    this._overlayPending = true;
    if (this._rafId === 0) {
      this._rafId = requestAnimationFrame(() => this._doRender());
    }
  }

  _doRender(): void {
    this._rafId = 0;
    if (this._disposed || this.deps.signal.aborted) return;
    if (this._pendingRender > 0) {
      this._pendingRender = 0;
      const req: RenderRequest = { action: this._pendingAction };
      if (this._pendingNavDelta) req.navDelta = this._pendingNavDelta;
      this._pendingAction = 'redraw';
      this._pendingNavDelta = null;
      this._pendingRedrawIsSettle = false;
      const drag = this._trailingDrag;
      if (drag?.ready) {
        this._trailingDrag = undefined;
        if (drag.region.phase === 'dragging' && drag.current()) this._applyNativeDrag(drag.region);
      }
      this.render(req);
    }
    if (this._overlayPending) this._renderEditOverlay();
  }

  public render(req?: RenderRequest): void {
    if (this._disposed || this.deps.signal.aborted) return;
    if (req?.action === 'nav' || this._vertexRegion?.phase === 'dragging')
      this._retireVertexSnapshot();
    this._scheduler?.schedule(req ?? { action: 'redraw' });
  }

  private _frameStarted = 0;
  private _frameCurrent = () => true;

  _renderFull(): void {
    this._clearFastTransform();
    const t0 = performance.now();
    this._frameStarted = t0;
    this._renderImpl();
    if (this._painter?.frameComplete === false && !this._painter.framePresented) {
      if (this._painter.frameRetained && this._paintedTransform) {
        this._applyFastTransform(
          relativeAffineDelta(this._paintedTransform, this.deps.view._viewport.transform),
        );
        this._scheduler.recordFrame(
          Math.max(SLOW_FRAME_MS + 1, performance.now() - t0),
          this._captureRenderSnapshot(),
        );
      } else this._paintedTransform = null;
      return;
    }
    const { mx, my, bx, by } = this.deps.view._viewport.transform;
    this._paintedTransform = { mx, my, bx, by };
    if (this._navSnapshotTransform) this._navSnapshotTransform = this._paintedTransform;
    this._scheduler.recordFrame(performance.now() - t0, this._captureRenderSnapshot());
  }

  private _vertexRegion?: VertexDragRegion;
  private _trailingDrag?: { region: VertexDragRegion; current: () => boolean; ready: boolean };
  private _vertexPatch?: VertexDragPatch;
  private _vertexHandoff?: ReturnType<typeof setTimeout>;

  private _vertexPatchPadding(): number | null {
    const view = this.deps.view._viewport;
    const painted = this._paintedTransform,
      t = view.transform;
    if (
      !painted ||
      painted.mx !== t.mx ||
      painted.my !== t.my ||
      painted.bx !== t.bx ||
      painted.by !== t.by ||
      this._navSnapshotTransform ||
      this._passes.size ||
      view.screenPathFiltering ||
      view.geometryLodTolerance ||
      !this.deps.cache._featureQuery ||
      !this.backend ||
      (this._canvas.style.clipPath && !this._vertexRegion) ||
      !globalThis.CSS?.supports('clip-path', 'inset(100%)')
    )
      return null;
    const layers = this.deps.layers._getEffectiveLayers();
    for (const layer of layers) {
      if (
        layer.type === 'line' &&
        layer.layout?.visibility !== 'none' &&
        !resolveStyleLayer(this.deps.document.layers, layer.source, layer['source-layer'])
          ?.shapes &&
        this.deps.document._sources.get(layer.source)?.getArcs()
      )
        return null;
    }
    return patchPadding(layers, view.getLineScale(), this.backend !== 'canvas2d');
  }

  previewVertexDrag(region: VertexDragRegion): boolean {
    if (region.phase !== 'dragging') {
      // Only the originating drag can carry its own geometry change across pointerup.
      if (region.phase !== 'committed' || this._vertexRegion !== region) return false;
      this._vertexHandoff ??= setTimeout(() => this._clearVertexPatch(), VERTEX_HANDOFF_MS);
      this._queueRender();
      return true;
    }
    if (!this._painter) return false;
    if (this._vertexRegion && this._vertexRegion !== region) {
      this._retireVertexSnapshot();
      region.native = true;
    }
    // WebGPU's presented swapchain texture is no longer a readable canvas bitmap.
    if (
      (!this._vertexRegion && this._pendingRender > 0) ||
      this.backend === 'webgpu' ||
      (this._canvas && this._canvas.width * this._canvas.height > MAX_DRAG_PIXELS)
    )
      region.native = true;
    if (
      !region.native &&
      (!region.valid ||
        this._painter.frameComplete === false ||
        this._vertexPatchPadding() === null)
    ) {
      if (!this._usesVertexChunks(region)) return false;
      region.native = true;
    }
    if (region.native) {
      if (this._vertexRegion === region) this._clearVertexPatch();
      this._scheduleOverlayRender();
      this._queueNativeDrag(region);
      return true;
    }
    this._vertexRegion = region;
    this._scheduleOverlayRender();
    return true;
  }

  private _usesVertexChunks(region: VertexDragRegion): boolean {
    return (
      !!this._painter.retainedVectorChunks &&
      !this.deps.view._viewport.geometryLodTolerance &&
      region.untrackedSources.size === 0
    );
  }

  private _queueNativeDrag(region: VertexDragRegion): void {
    // Leave the in-flight geometry stable and consume the latest target on the next frame.
    const entering = !region.deferMoves;
    region.deferMoves = true;
    if (this._trailingDrag?.region !== region)
      this._trailingDrag = { region, current: this._frameCurrent, ready: entering };
    // The first pointer move already wrote to the arcs, so an in-flight frame can be stale.
    if (entering) this._queueRender();
    else this._flushNativeDrag();
  }

  private _flushNativeDrag(): void {
    const trailing = this._trailingDrag;
    if (!trailing) return;
    if (trailing.region.phase !== 'dragging' || !trailing.current() || this._disposed) {
      this._trailingDrag = undefined;
      return;
    }
    if (trailing.ready || this._painter.frameComplete === false || this._pendingRender) return;
    trailing.ready = true;
    this._queueRender();
  }

  private _applyNativeDrag(region: VertexDragRegion): void {
    region.applyQueuedMoves();
    if (!this._usesVertexChunks(region))
      for (const sourceId of region.sources) this.clearLodCache({ sourceId });
  }

  private _paintVertexPatch(): void {
    const region = this._vertexRegion;
    if (!region) return;
    const padding = this._vertexPatchPadding();
    if (region.phase === 'cancelled' || !region.valid || padding === null) {
      this._clearVertexPatch();
      if (region.phase === 'dragging') {
        region.native = true;
        this._queueNativeDrag(region);
      }
      return;
    }
    const view = this.deps.view._viewport,
      deps = this.deps;
    this._vertexPatch ??= new VertexDragPatch(this._canvas);
    const drawn = this._vertexPatch.paint(
      region,
      view.transform,
      view.width,
      view.height,
      window.devicePixelRatio || 1,
      padding,
      view.getLineScale(),
      (boxes) => {
        const layers: PatchLayer[] = [];
        // Count repeated broad-phase hits as well as unique draw work on this frame.
        let remainingHits = 32_000,
          remainingFeatures = 12_000,
          remainingVertices = 96_000;
        for (const spec of deps.layers._getEffectiveLayers()) {
          if (spec.layout?.visibility === 'none' || spec.type === 'circle') continue;
          const native = resolveStyleLayer(deps.document.layers, spec.source, spec['source-layer']);
          const arcs = deps.document._sources.get(spec.source)?.getArcs();
          if (!native?.shapes || !arcs) continue;
          const counts = arcs.getVertexData?.().nn;
          if (!counts || native.geometry_type === 'point') return null;
          const ids = new Set<number>();
          for (const box of [
            ...boxes,
            ...region.offscreenOrigins(arcs, view.transform, view.width, view.height),
          ]) {
            const found = deps.cache._featureQuery!.getRenderCandidates(
              spec.source,
              native,
              box,
              Math.min(remainingHits, remainingFeatures + ids.size),
            );
            if (!found) return null;
            remainingHits -= found.length;
            for (const id of found) {
              if (ids.has(id)) continue;
              ids.add(id);
              if (--remainingFeatures < 0) return null;
              for (const part of (native.shapes[id] as PathShape | null) ?? [])
                for (const arc of part) {
                  remainingVertices -= counts[arc < 0 ? ~arc : arc];
                  if (remainingVertices < 0) return null;
                }
            }
          }
          layers.push({ spec, native, arcs, candidates: Uint32Array.from(ids).sort() });
        }
        return layers;
      },
    );
    if (!drawn) {
      region.native = true;
      this._clearVertexPatch();
      if (region.phase === 'dragging') this._queueNativeDrag(region);
    }
  }

  private _retireVertexSnapshot(): void {
    const region = this._vertexRegion;
    if (!region) return;
    this._clearVertexPatch();
    if (region.phase === 'dragging') {
      region.native = true;
      if (!this._usesVertexChunks(region))
        for (const id of region.sources) this.clearLodCache({ sourceId: id });
    }
  }

  private _clearVertexPatch(): void {
    if (this._vertexHandoff !== undefined) clearTimeout(this._vertexHandoff);
    this._vertexHandoff = undefined;
    if (!this._vertexRegion) return;
    this._vertexPatch?.dispose();
    this._vertexPatch = undefined;
    this._vertexRegion = undefined;
  }

  private _prepareIcons(): void {
    const icons = this.deps.layers
      ._getEffectiveLayers()
      .flatMap((layer) =>
        layer.type === 'circle' &&
        layer.icon?.enabled !== false &&
        layer.icon &&
        layer.layout?.visibility !== 'none'
          ? [layer.icon]
          : [],
      );
    if (!icons.length) {
      this._icons?.dispose();
      this._icons = null;
      this._painter.clearIcons?.();
      return;
    }
    this._icons ??= new PointIconImages(
      () => this._schedulePreparedRender(),
      (asset) => {
        this._painter.forgetImage?.(asset.image);
        this._painter.clearIcons?.();
      },
      (_url, error) => this.deps.events.fire('warning', { layerId: 'point-icons', error }),
    );
    this._icons.retain(icons);
  }
  private _deletionRegion(
    bounds: readonly [number, number, number, number] | null,
  ): CanvasDirtyRegion | null {
    const view = this.deps.view._viewport;
    const painted = this._paintedTransform;
    const transform = view.transform;
    if (
      !bounds ||
      !bounds.every(Number.isFinite) ||
      !this._painter.clearRegion ||
      this._painter.backend !== 'canvas2d' ||
      this._painter.frameComplete === false ||
      this._passes.size ||
      this._navSnapshotTransform ||
      !painted ||
      view.screenPathFiltering ||
      (view.geometryLodTolerance ?? 0) > 0 ||
      transform.mx !== painted.mx ||
      transform.my !== painted.my ||
      transform.bx !== painted.bx ||
      transform.by !== painted.by
    )
      return null;
    return planCanvasDirtyRegion({
      bounds,
      transform,
      layers: this.deps.layers._getEffectiveLayers(),
      pixelRatio: window.devicePixelRatio || 1,
      canvasWidth: this._canvas.width,
      canvasHeight: this._canvas.height,
    });
  }

  _renderImpl(): void {
    this._painter.setCooperativeRendering?.(this._passes.size === 0);
    this._prepareIcons();
    const transform = this.deps.view._viewport.transform;
    const captured = transform.clone();
    const sources = [...this.deps.document._sources].map(([id, source]) => {
      const dataset = source.getDataset?.();
      return {
        id,
        source,
        dataset,
        geometry: dataset?.editVersion,
        attributes: dataset?.attributeVersion,
      };
    });
    this._frameCurrent = () => {
      const view = this.deps.view._viewport.transform;
      return (
        !this._disposed &&
        !this.deps.signal.aborted &&
        view.mx === captured.mx &&
        view.my === captured.my &&
        view.bx === captured.bx &&
        view.by === captured.by &&
        sources.length === this.deps.document._sources.size &&
        sources.every(
          ({ id, source, dataset, geometry, attributes }) =>
            this.deps.document._sources.get(id) === source &&
            source.getDataset?.() === dataset &&
            dataset?.editVersion === geometry &&
            dataset?.attributeVersion === attributes,
        )
      );
    };
    this._painter.setScreenPathFiltering?.(this.deps.view._viewport.screenPathFiltering ?? false);
    this.deps.layers._filterResolver.withDeferredErrors(this._deferDiagnostic, () => {
      const region = this._deletionRegion(this._dirtyBounds);
      this._dirtyBounds = null;
      this._painter.setTransform(transform);

      if (region) this._painter.clearRegion!(region.clipRect);
      else this._painter.clear();

      const lineScale = this.deps.view._viewport.getLineScale();
      const pixelSize = 1 / Math.abs(transform.mx);
      try {
        this._renderPasses('before-layers');
        this._renderLayers(pixelSize, lineScale, undefined, undefined, region?.queryBounds);
        this._painter.setLayerContext?.(null);
        this._renderPasses('after-layers');
        this._renderBoundLabels();
      } finally {
        this._painter.setLayerContext?.(null);
        this._painter.finishFrame?.();
      }
    });
    if (this._vertexRegion?.phase === 'committed' && this._painter.frameComplete !== false)
      this._clearVertexPatch();
    this._renderEditOverlay();
    this._flushNativeDrag();
  }

  _renderEditOverlay(): void {
    this._overlayPending = false;
    const edit = this.deps.editState._editState;
    const measurement = edit.mode === 'measure' ? edit.measurement : null;
    if (!measurement && this._measurementText) {
      this._measurementText.dispose();
      this._measurementText = undefined;
    }
    const hasHighlights = this.deps.document._highlightManager.size > 0;
    const hasOverlay = !!(
      hasHighlights ||
      this.deps.editState._editState.vertex ||
      this.deps.editState._editState.draw ||
      this.deps.editState._editState.measurement
    );
    if (!hasOverlay && !this._overlayPainted) {
      this._paintVertexPatch();
      return;
    }
    const viewport = this.deps.view._viewport;
    this._overlayPainter.setScreenPathFiltering?.(viewport.screenPathFiltering ?? false);
    this._overlayPainter.setTransform(viewport.transform);
    this._overlayPainter.clear();
    this._overlayPainted = hasOverlay;
    if (hasHighlights) this._renderHighlight(viewport.transform, viewport.getLineScale());
    const vertexState = this.deps.editState._editState.vertex;
    const vertexArcFilter =
      this.deps.editState._editState.mode === 'vertex' && vertexState
        ? this.deps.view._viewport.getArcFilter(vertexState.arcs as unknown as ArcCollection)
        : undefined;
    this._editOverlay.render(
      this.deps.editState._editState.mode,
      vertexState,
      this.deps.editState._editState.draw,
      this.deps.editState._editState.measurement,
      vertexArcFilter,
      measurement
        ? (this._measurementText ??= new MeasurementText(
            this._newLabelAtlas(),
            () => this._scheduleOverlayRender(),
            (error) => this.deps.events.fire('error', { error }),
          )).request(measurement, window.devicePixelRatio || 1)
        : undefined,
    );
    this._paintVertexPatch();
  }

  _captureRenderSnapshot(): RenderSnapshot {
    return {
      canvasWidth: this._canvas.width,
      canvasHeight: this._canvas.height,
      pixelRatio: window.devicePixelRatio || 1,
    };
  }

  _applyFastTransform(delta: AffineDelta): void {
    const view = this.deps.view._viewport;
    if (
      !this._canvas.style.transform &&
      Math.max(this._scheduler.lastFrameMs, this._painter.pollNavigationFrameMs?.() ?? 0) <=
        SLOW_FRAME_MS &&
      this._painter.renderNavigation?.(
        view.transform,
        this._labels?.preview(
          view.transform,
          view.width,
          view.height,
          Math.min(1, view.getMapScale()),
        ),
      )
    ) {
      this._clearFastTransform();
      const { mx, my, bx, by } = view.transform;
      this._paintedTransform = { mx, my, bx, by };
      if (this._navSnapshotTransform) this._navSnapshotTransform = this._paintedTransform;
    } else {
      this._canvas.style.transformOrigin = 'top left';
      this._canvas.style.transform = `translate(${delta.tx}px,${delta.ty}px) scale(${delta.sx},${delta.sy})`;
    }
    this._renderEditOverlay();
  }

  _clearFastTransform(): void {
    if (!this._canvas.style.transform) return;
    this._canvas.style.transform = '';
    this._canvas.style.transformOrigin = '';
  }

  _renderLayers(
    pixelSize: number,
    lineScale: number,
    selectedLayers?: readonly ReturnType<LayerServiceImpl['_getEffectiveLayers']>[number][],
    retainLayerIds?: ReadonlySet<string>,
    queryBounds?: CanvasDirtyRegion['queryBounds'],
  ): void {
    if (
      selectedLayers === undefined &&
      [...this._passes.values()].some((stage) => typeof stage === 'object')
    ) {
      const all = this.deps.layers._getEffectiveLayers();
      const retain = new Set(all.map((layer) => layer.id));
      const viewport = this.deps.view._viewport;
      const frame: RenderFrame = {
        transform: viewport.transform.clone(),
        width: viewport.width,
        height: viewport.height,
        pixelRatio: window.devicePixelRatio || 1,
        painter: this._painter,
      };
      for (const block of sourceRenderBlocks(all, this._passes, this._sourceOrder)) {
        if ('layers' in block)
          this._renderLayers(pixelSize, lineScale, block.layers, retain, queryBounds);
        else this._renderPass(block.pass, frame);
      }
      return;
    }
    renderLayers(
      {
        layers: selectedLayers ?? this.deps.layers._getEffectiveLayers(),
        retainLayerIds,
        sources: this.deps.document._sources,
        viewport: this.deps.view._viewport,
        painter: this._painter,
        iconImages: this._icons,
        styleResolver: this._styleResolver,
        filterResolver: this.deps.layers._filterResolver,
        resolveSourceLayer: (sourceId, sourceLayerName) =>
          resolveStyleLayer(this.deps.document.layers, sourceId, sourceLayerName),
        getLayerArcIds: (sourceId, ml, arcs) => this.deps.cache._getLayerArcIds(sourceId, ml, arcs),
        getRenderCandidates: (sourceId, ml, bounds) =>
          this.deps.cache._featureQuery?.getRenderCandidates(sourceId, ml, queryBounds ?? bounds) ??
          null,
      },
      pixelSize,
      lineScale,
    );
  }

  private _renderBoundLabels(): void {
    if (!this._painter.drawLabels) return;
    const frame = this._requestBoundLabels();
    if (frame) this._painter.drawLabels(frame);
    else {
      this._retireLabels();
      this._painter.clearLabels?.();
    }
  }
  private _requestBoundLabels() {
    const bindings: LabelBinding[] = [];
    for (const spec of this.deps.layers._getEffectiveLayers()) {
      if (!spec.label || spec.label.enabled === false || spec.layout?.visibility === 'none')
        continue;
      const source = this.deps.document._sources.get(spec.source);
      const dataset = source?.getDataset();
      const layer = resolveStyleLayer(this.deps.document.layers, spec.source, spec['source-layer']);
      if (!dataset || !layer) continue;
      const mask = spec.filter
        ? this.deps.layers._filterResolver.mask({
            layerId: spec.id,
            filter: spec.filter,
            dataset,
            layer,
          })
        : null;
      bindings.push({
        id: spec.id,
        dataset,
        layer,
        options: spec.label,
        mask,
        pointRadius:
          spec.type === 'circle'
            ? Math.max(spec.paint?.['circle-radius'] ?? 4, this._icons?.get(spec.icon)?.radius ?? 0)
            : undefined,
      });
    }
    if (!bindings.length) return;
    this._labels ??= new BoundLabelManager(
      () => this._schedulePreparedRender(),
      (error) => this.deps.events.fire('error', { error }),
      this._newLabelAtlas(),
    );
    this._labels.pause(this._navSnapshotTransform !== null && !this._painter.renderNavigation);
    const view = this.deps.view._viewport;
    return this._labels.request(
      bindings,
      view.transform,
      view.width,
      view.height,
      window.devicePixelRatio || 1,
      this._navSnapshotTransform !== null && !!this._painter.renderNavigation,
      Math.min(1, view.getMapScale()),
    );
  }

  _renderHighlight(transform: AffineTransform, lineScale: number): void {
    const visibleKeys = this.deps.layers._getVisibleLayerKeys();
    this.deps.layers._filterResolver.withDeferredErrors(this._deferDiagnostic, () => {
      this.deps.document._highlightManager.renderHighlights(
        this._overlayPainter,
        this.deps.document._sources,
        transform,
        lineScale,
        visibleKeys,
        this.deps.layers._featureMaskForPick,
        this.deps.view._viewport.geometryLodTolerance,
      );
    });
  }

  public resize(): void {
    this._updateSize();
    this.deps.view._viewport.setExtent(this.deps.view._viewport.extent);
    this.deps.events.fire('resize');
  }

  _overlayCanvas!: HTMLCanvasElement;
  async initialize(): Promise<void> {
    const container = this.deps.surface._canvasContainer;
    this._canvas = document.createElement('canvas');
    this._canvas.style.position = 'absolute';
    this._canvas.style.top = '0';
    this._canvas.style.left = '0';
    container.appendChild(this._canvas);
    this._painter = await this._createPainter(this._canvas, 'main');
    this._painter.setFrameCallback?.(
      (transform) => {
        if (!this._scheduler || this._disposed || this.deps.signal.aborted) return;
        this._clearFastTransform();
        const { mx, my, bx, by } = transform;
        this._paintedTransform = { mx, my, bx, by };
        if (this._navSnapshotTransform) this._navSnapshotTransform = this._paintedTransform;
        if (this._vertexRegion?.phase === 'committed') this._clearVertexPatch();
        this._scheduler.recordFrame(
          performance.now() - this._frameStarted,
          this._captureRenderSnapshot(),
        );
        this._renderEditOverlay();
        this._flushNativeDrag();
      },
      () => this._frameCurrent(),
    );
    this._painter.setPixelRatio(window.devicePixelRatio || 1);
    this._overlayCanvas = document.createElement('canvas');
    this._overlayCanvas.style.position = 'absolute';
    this._overlayCanvas.style.top = '0';
    this._overlayCanvas.style.left = '0';
    this._overlayCanvas.style.pointerEvents = 'none';
    container.appendChild(this._overlayCanvas);
    this._overlayPainter = await this._createPainter(this._overlayCanvas, 'overlay');
    this._overlayPainter.setPixelRatio(window.devicePixelRatio || 1);
    this._editOverlay = new EditOverlayRenderer(this._overlayPainter);
    this._scheduler = new RenderScheduler({
      fullRedraw: () => this._renderFull(),
      requestRedraw: () => this._scheduleRender('redraw', undefined, true),
      fastNav: (delta) => this._applyFastTransform(delta),
      preferFastNav: (ms) =>
        !!this._canvas.style.transform || this._painter.prefersFastNavigation?.(ms),
      getSnapshot: () => this._captureRenderSnapshot(),
    });
    this._updateSize();
    if (this._initialRenderRequested) {
      this._initialRenderRequested = false;
      this._scheduleRender();
    }
  }
  private async _createPainter(
    canvas: HTMLCanvasElement,
    role: 'main' | 'overlay',
  ): Promise<EditPainter> {
    const signal = this.deps.signal;
    const pending = Promise.resolve(
      this.deps.painterFactory.create(canvas, {
        role,
        signal,
        invalidate: (reason) => {
          if (this._disposed || signal.aborted) return;
          if (!this._scheduler) {
            this._initialRenderRequested = true;
            return;
          }
          if (role === 'main' && reason === 'geometry') this._schedulePreparedRender();
          else this._scheduleRender();
        },
        report: (error) => {
          if (!this._disposed) this.deps.events.fire('error', { error });
        },
      }),
    ).then((painter) => {
      if (signal.aborted) {
        painter.dispose?.();
        canvas.width = canvas.height = 0;
        canvas.remove();
        signal.throwIfAborted();
      }
      return painter;
    });
    const painter = await awaitWithSignal(pending, signal);
    if (this._disposed || this.deps.signal.aborted) {
      painter.dispose?.();
      canvas.width = canvas.height = 0;
      canvas.remove();
      throw new DOMException('Map disposed before painter initialization', 'AbortError');
    }
    canvas.dataset.emapRenderer = painter.backend ?? 'custom';
    return painter;
  }
  clearLodCache(options: { sourceId?: string; layerId?: string } = {}): void {
    if (!this._painter) return;
    const interrupted = this._painter.frameComplete === false && !!this._painter.cancelFrame;
    this._painter.cancelFrame?.();
    this._painter.clearGeometryCache?.(options);
    const cache = pointLodForPainter(this._painter);
    if (options.layerId !== undefined) cache.clear(options.layerId);
    else if (options.sourceId !== undefined) cache.clearSource(options.sourceId);
    else cache.clear();
    if (interrupted && !this._disposed) this._scheduleRender();
  }
  get closed(): Promise<void> {
    return settleDisposals([this._painter?.closed, this._overlayPainter?.closed]);
  }
  private _retireLabels(): void {
    this._labels?.dispose();
    this._labels = null;
  }
  dispose(): void {
    let failure: { error: unknown } | undefined;
    const attempt = (release: () => void): void => {
      try {
        release();
      } catch (error) {
        failure ??= { error };
      }
    };

    const firstDisposal = !this._disposed;
    this._disposed = true;
    if (firstDisposal) {
      this._initialRenderRequested = false;
      attempt(() => this._measurementText?.dispose());
      this._measurementText = undefined;
      attempt(() => this._glyphs.dispose());
      this._frameCurrent = () => false;
      this._trailingDrag = undefined;
      this._paintedTransform = null;
      attempt(() => this._clearVertexPatch());
      attempt(() => this._icons?.dispose());
      this._icons = null;
      attempt(() => this._painter?.clearIcons?.());
    }

    attempt(() => this._labels?.dispose());

    if (firstDisposal) {
      if (this._rafId !== 0) cancelAnimationFrame(this._rafId);
      for (const [id, onCancel] of this._diagnosticFrames) {
        cancelAnimationFrame(id);
        onCancel?.();
      }
      this._diagnosticFrames.clear();
      this._rafId = 0;
      this._pendingRender = 0;
      this._overlayPending = false;
      this._pendingAction = 'redraw';
      this._pendingNavDelta = null;
      this._navSnapshotTransform = null;
      if (this._wheelSettleTimer !== null) clearTimeout(this._wheelSettleTimer);
      this._wheelSettleTimer = null;
      this._passes.clear();
      attempt(() => this._scheduler?.dispose());
      attempt(() => this.clearLodCache());
    }

    attempt(() => this._painter?.dispose?.());
    attempt(() => this._overlayPainter?.dispose?.());
    if (firstDisposal) {
      // Detaching a DOM node alone does not release backing pixels when a host
      // still retains a disposed map/provider handle for diagnostics.
      for (const canvas of [this._canvas, this._overlayCanvas]) {
        if (!canvas) continue;
        attempt(() => {
          canvas.width = 0;
          canvas.height = 0;
        });
        attempt(() => canvas.remove());
      }
    }
    if (failure) throw failure.error;
  }

  getPointLodPick(
    sourceId: string,
    ml: MapshaperLayer,
    bounds: readonly number[],
  ): PointLodPick | null {
    const source = this.deps.document._sources.get(sourceId);
    if (!source || !this._painter) return null;
    const dataset = source.getDataset?.();
    const selections: PointLodPick['selections'] = [];
    const fullDetailMasks: PointLodPick['fullDetailMasks'] = [];
    for (const spec of this.deps.layers._getEffectiveLayers()) {
      if (
        spec.type !== 'circle' ||
        spec.source !== sourceId ||
        spec.layout?.visibility === 'none' ||
        resolveStyleLayer(this.deps.document.layers, sourceId, spec['source-layer']) !== ml
      )
        continue;
      const mask =
        spec.filter && dataset
          ? this.deps.layers._filterResolver.mask({
              layerId: spec.id,
              filter: spec.filter,
              dataset,
              layer: ml,
            })
          : null;
      const cache = pointLodForPainter(this._painter);
      const painted = cache.queryPainted(spec, ml, dataset, mask, bounds);
      const viewBounds = this.deps.view._viewport.getViewBounds();
      const padding =
        (Number(spec.paint?.['circle-radius']) || 4) /
        Math.abs(this.deps.view._viewport.transform.mx);
      const renderBounds = viewBounds
        ? [
            viewBounds[0] - padding,
            viewBounds[1] - padding,
            viewBounds[2] + padding,
            viewBounds[3] + padding,
          ]
        : null;
      const lod =
        painted !== undefined
          ? painted
          : cache.query(spec, ml, dataset, mask, this.deps.view._viewport.transform, bounds, {
              width: this.deps.view._viewport.width ?? 1024,
              height: this.deps.view._viewport.height ?? 768,
              bounds: renderBounds ?? undefined,
              getCandidates: () =>
                renderBounds
                  ? this.deps.cache._featureQuery.getRenderCandidates(sourceId, ml, renderBounds)
                  : null,
            });
      if (lod) selections.push(lod);
      else fullDetailMasks.push(mask);
    }
    if (!selections.length) return null;
    const layerId = getLayerId(ml, source.getLayers().indexOf(ml));
    return {
      selections,
      fullDetailMasks,
      overlayIds: [
        ...(this.deps.document._selection?.getByLayer(sourceId, layerId) ?? []),
        ...(this.deps.document._highlightManager?.getByLayer(sourceId, layerId) ?? []),
      ],
    };
  }

  constructor(private readonly deps: Dependencies) {
    const stack = deps.defaultFontStack ?? DEFAULT_FONT_STACK;
    validateFontStack(stack);
    this._fontStack = [...stack];
    this._glyphs = new GlyphStore(
      deps.glyphs === undefined ? undefined : { url: deps.glyphs },
      (error) => this.deps.events.fire('error', { error }),
    );
  }
}
