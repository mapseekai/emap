import type { WorkerRuntime } from '@mapseekai/tasklane';
import { selectPathMembers } from '../../engine/rendering/luma/path-members';
import { PolygonPresentation, type PolygonChannel } from './polygon-presentation';
import type { MeshDraw } from './mesh-command-cache';
import { compactStrokeCompatible } from '../../engine/rendering/luma/compact-stroke';
import { screenPathFrame } from '../../engine/rendering/luma/screen-path-frame';
import { SLOW_FRAME_MS } from '../../engine/rendering/render-scheduler';
import { fillStorageBounds } from '../../engine/rendering/luma/fill-storage';
import type { GeometryEntry } from './geometry-cache';
import { GeometryChunkCache, type GeometryRequest } from './geometry-cache';
import type { GeometryInput } from '../../engine/rendering/luma/geometry-jobs';
import {
  cameraUniforms,
  groundBounds,
  perspectiveActive,
} from '../../domain/geo/perspective-transform';
import { arcVisibilityFilter, arcVisibilityKey } from '../../domain/geo/arc-visibility';
import { GpuRenderer } from './gpu-renderer';
import { GpuColors } from './colors';
import { useMsaaPath } from './path-pipeline';
import {
  PainterGeometryCache,
  type GeometryKey,
  type PreparedGeometry,
  type CachedGeometry,
} from './painter-cache';
import { pointsFromShapes, arcIdsFromShapes, readPart } from '../../engine/rendering/luma/geometry';
import {
  polygonGeometry,
  lineGeometry,
  markerVertices,
  sparsePolygonShapes,
  type Point,
  type Shapes,
} from '../../engine/rendering/luma/geometry';
import { pathGeometry } from '../../engine/rendering/luma/path-geometry';
import { flatScreenPathGeometry } from '../../engine/rendering/luma/flat-path';
import type { ScreenPathRequest } from '../../engine/rendering/luma/screen-paths';
import {
  LAYER_BITMAP_KEY,
  LAYER_VERTEX_EDITS,
  LayerBitmapRevision,
  type LayerPresentationContext,
} from '../../engine/rendering/layer-presentation';
import { CanvasPainter } from '../../engine/rendering/canvas-painter';
import type {
  EditPainter,
  ArrowDotPathOptions,
  PolygonFillOptions,
  PolygonDrawOptions,
  DrawOverlayState,
  MeasurementOverlayState,
  MeasurementTextResolver,
} from '../../engine/rendering/painter';
import type { PointIcon } from '../../engine/rendering/icons/images';
import type { LabelFrame } from '../../engine/rendering/labels/manager';
import { AffineTransform } from '../../domain/geo/transform';
import {
  absArcId,
  type ArcCollection,
  type PathShape,
  type StrokeStyle,
  type PointStyle,
  type VertexDotStyle,
} from '../../shared/types/mapshaper-types';
import type { RendererBackend } from '../../engine/map/renderer';
import type { MeshPaint, Rect } from './types';

interface Options {
  invalidate: (reason?: 'geometry') => void;
  report: (error: Error) => void;
  signal?: AbortSignal;
  workerRuntime?: WorkerRuntime;
  geometryWorkerUrl?: string | URL;
  screenPathFiltering?: boolean;
}
type DrawCommand =
  | { kind: 'mesh'; draws: MeshDraw[]; paint: MeshPaint; sequence?: boolean }
  | { kind: 'icon'; mesh: MeshDraw['mesh']; icon: PointIcon }
  | {
      kind: 'image';
      image: CanvasImageSource | ImageData;
      bounds: Rect;
      opacity: number;
      smoothing: boolean;
      clip?: Rect;
      immutable: boolean;
    }
  | { kind: 'forced'; draw: () => void };

function copyPaint(paint: MeshPaint): MeshPaint {
  return {
    ...paint,
    color: [...paint.color],
    marker: paint.marker?.slice(),
    dash: paint.dash?.slice(),
    screenView: paint.screenView && [...paint.screenView],
    arrow: paint.arrow && { ...paint.arrow },
  };
}
function copyIcon(icon: PointIcon): PointIcon {
  return {
    ...icon,
    asset: { ...icon.asset },
    color: [...icon.color],
    rect: [...icon.rect],
    size: [...icon.size],
    anchor: [...icon.anchor],
    offset: [...icon.offset],
    bounds: [...icon.bounds],
  };
}
function sameValues(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
}
function sameVertexFrame(painted: readonly unknown[], next: readonly unknown[]): boolean {
  return (
    painted.length === next.length &&
    painted.every((value, index) => {
      const current = next[index];
      return (
        Object.is(value, current) ||
        (value instanceof LayerBitmapRevision &&
          current instanceof LayerBitmapRevision &&
          value.vertexSeries === current.vertexSeries)
      );
    })
  );
}
const beginLayer = Symbol('beginLayer');
const endNativeLayer = Symbol('endNativeLayer');

function layerFrameKey(context: LayerPresentationContext): unknown[] {
  const bitmap = context[LAYER_BITMAP_KEY];
  return [
    beginLayer,
    context.sourceId,
    context.id,
    bitmap?.[2] ?? context.content,
    bitmap === undefined ? context.bounds : bitmap[1],
    context.geometryLod,
  ];
}

function sameDeleteFrame(painted: readonly unknown[], next: readonly unknown[]): boolean {
  let p = 0,
    n = 0;
  while (p < painted.length && n < next.length) {
    const previous = painted[p++],
      current = next[n++];
    if (Object.is(previous, current)) continue;
    if (
      !(
        previous instanceof LayerBitmapRevision &&
        current instanceof LayerBitmapRevision &&
        previous.deleteSeries === current.deleteSeries
      )
    )
      return false;
    // The same layer/style may have fewer draw calls after its last feature of a color is deleted.
    while (p < painted.length && painted[p] !== endNativeLayer) p++;
    while (n < next.length && next[n] !== endNativeLayer) n++;
  }
  return p === painted.length && n === next.length;
}

function commandState(command: DrawCommand): unknown[] | null {
  const numbers = (values?: readonly number[]) => [values?.length, ...(values ?? [])];
  const mesh = (value: MeshDraw['mesh']) => [
    value,
    value.buffer,
    value.indices,
    value.kind,
    value.count,
    value.indexBytes,
    value.firstIndex,
    value.firstInstance,
    value.logicalCount,
    value.compactStroke,
    value.compactStrokeXY,
    value.solidPath,
    value.pageSlice?.page,
    value.pageSlice?.released,
  ];
  switch (command.kind) {
    case 'mesh': {
      const p = command.paint;
      return [
        'mesh',
        !!command.sequence,
        ...p.color,
        p.width,
        p.radius,
        p.filled,
        ...numbers(p.marker),
        ...numbers(p.dash),
        p.arrow?.spacing,
        p.arrow?.size,
        p.screenSpace,
        ...numbers(p.screenView),
        command.draws.length,
        ...command.draws.flatMap((d) => [
          ...mesh(d.mesh),
          d.ranges?.length,
          ...(d.ranges?.flatMap((r) => [r.firstInstance, r.count]) ?? []),
          d.indexRanges?.length,
          ...(d.indexRanges?.flatMap((r) => [r.firstIndex, r.indexCount]) ?? []),
        ]),
      ];
    }
    case 'icon': {
      const i = command.icon;
      return [
        'icon',
        ...mesh(command.mesh),
        i.asset.image,
        i.asset.width,
        i.asset.height,
        ...i.color,
        ...i.rect,
        ...i.size,
        ...i.anchor,
        ...i.offset,
        i.angle,
        !!i.tint,
      ];
    }
    case 'image':
      return command.immutable
        ? [
            'image',
            command.image,
            ...command.bounds,
            command.opacity,
            command.smoothing,
            ...numbers(command.clip),
          ]
        : null;
    case 'forced':
      return null;
  }
}
export class LumaPainter implements EditPainter {
  readonly retainedVectorChunks = true;
  private transform = new AffineTransform();
  private width = 1;
  private height = 1;
  private pixelRatio = 1;
  private screenPathFiltering = false;
  private active = false;
  private frameStarted = 0;
  private completionSample: {
    start: number;
    probe: ReturnType<GpuRenderer['probeCompletion']>;
  } | null = null;
  private completionSampleAt = -Infinity;
  private completionMs: number | null = null;
  private queueBusyMs: number | null = null;
  private navigationCpuMs = 0;
  private previousNavigationSlow = false;
  private disposed = false;
  private colors: GpuColors;
  private cache: PainterGeometryCache;
  private decoration: { canvas: HTMLCanvasElement; painter: CanvasPainter } | null = null;
  private images = new Set<CanvasImageSource | ImageData>();
  private lastImages = new Set<CanvasImageSource | ImageData>();
  private chunks: GeometryChunkCache;
  private commands: (() => void)[] = [];
  private preparations: (() => void)[] = [];
  private passErrors: { report: (error: unknown) => void; next: number; failedAt: number } | null =
    null;
  private requestGuards = new Map<GeometryRequest, (() => boolean)[]>();
  private imageGuards = new Map<CanvasImageSource | ImageData, (() => boolean)[]>();
  private selected: DrawCommand[] = [];
  private lastPresentation: { camera: number[]; commands: unknown[][] } | null = null;
  private paintedCommands: (() => void)[] = [];
  private drawnEntries = new Set<GeometryEntry>();
  private hasLabels = false;
  private navigationLabels: LabelFrame | undefined;
  private presentation = { presented: 0, partial: 0, complete: 0, replays: 0 };
  framePresented = false;
  private requests: GeometryRequest[] = [];
  private polygonScope: {
    channels: PolygonChannel[];
    order: number;
    immediate: boolean;
  } | null = null;
  private hasViewportPolygon = false;
  private polygons = new Map<
    string,
    { signature: string; sourceId: string; layerId: string; presentation: PolygonPresentation }
  >();
  private polygonKeys = new Set<string>();
  private polygonSlots = new Map<string, number>();
  private polygonFrames: { presentation: PolygonPresentation; valid: () => boolean }[] = [];
  private sparseDeleteSelections = new WeakMap<
    LayerBitmapRevision,
    Map<
      string,
      {
        revision: number;
        shapes: Shapes;
        arcs: ArcCollection;
        style: string;
        scaleX: number;
        scaleY: number;
        coverage: Rect;
        visible: Shapes | null;
      }
    >
  >();
  private strokeScopes = new Map<
    string,
    { channels: (PolygonChannel & { valid: () => boolean })[]; presentation: PolygonPresentation }
  >();
  private context: LayerPresentationContext | null = null;
  private paintedContent: readonly unknown[] | null = null;
  private frameContent: unknown[] = [];
  private frameVersioned: boolean | undefined;
  private paintedDimensions = '';
  private bitmapRetained = false;
  private paintedCamera: readonly number[] | undefined;
  private deleteWaitBuilds = -1;
  private deleteWait?: ReturnType<typeof setTimeout> | 'expired';
  private paintedComplete = false;
  private paintedVisible = false;
  frameComplete = true;
  frameRetained = false;
  private constructor(
    private readonly canvas: HTMLCanvasElement,
    readonly backend: Exclude<RendererBackend, 'canvas2d'>,
    readonly gpu: GpuRenderer,
    private readonly options: Options,
  ) {
    this.screenPathFiltering = options.screenPathFiltering ?? false;
    this.colors = new GpuColors(canvas);
    this.cache = new PainterGeometryCache(gpu, undefined, (incoming) =>
      this.chunks.admitExternal(incoming),
    );
    this.chunks = new GeometryChunkCache(gpu, {
      workerRuntime: options.workerRuntime,
      externalBytes: () =>
        this.cache.byteSize +
        Math.max(this.gpu.pageSlackBytes ?? 0, this.gpu.pageReservationBytes ?? 0),
      invalidate: () => options.invalidate('geometry'),
      report: options.report,
      retainPresentation: () => {
        if (this.disposed || this.paintedContent === null || !this.paintedVisible) return false;
        this.bitmapRetained = true;
        this.paintedCommands = [];
        this.drawnEntries.clear();
        return true;
      },
      workerUrl: options.geometryWorkerUrl
        ? new URL(String(options.geometryWorkerUrl), canvas.ownerDocument.baseURI)
        : new URL('emap-geometry-worker.js', import.meta.url),
    });
  }
  static async create(
    canvas: HTMLCanvasElement,
    backend: Exclude<RendererBackend, 'canvas2d'>,
    options: Options,
  ): Promise<LumaPainter> {
    options.signal?.throwIfAborted();
    let painter: LumaPainter | undefined;
    const gpu = await GpuRenderer.create(
      canvas,
      () => {
        painter?.clearGeometryCache();
        options.invalidate();
      },
      options.report,
      backend === 'webgl2' ? 'webgl' : 'webgpu',
    );
    try {
      options.signal?.throwIfAborted();
      painter = new LumaPainter(canvas, backend, gpu, options);
      return painter;
    } catch (error) {
      gpu.dispose();
      throw error;
    }
  }
  get stats() {
    return {
      ...this.gpu.stats,
      geometryCache: this.cache.stats,
      geometryChunks: this.chunks.stats,
      geometryPages: this.gpu.pageStats,
      renderCommands: this.gpu.commandStats,
      presentation: { ...this.presentation },
      navigationFrameMs: this.navigationCost(performance.now()),
      navigationTiming: {
        cpuMs: this.navigationCpuMs,
        gpuMs: null,
        completionMs: this.completionMs,
        queueBusyMs: this.queueBusyMs,
        pending: this.completionSample !== null,
      },
      text: this.gpu.textStats,
      memory: this.gpu.memoryStats,
    };
  }
  prefersFastNavigation(lastFrameMs: number): boolean {
    const chunked = this.drawnEntries.size > 0 || !this.frameComplete;
    const cost = this.pollNavigationFrameMs();
    if (chunked)
      return lastFrameMs > SLOW_FRAME_MS || cost > SLOW_FRAME_MS || !this.hasViewportPolygon;
    const slow = lastFrameMs > SLOW_FRAME_MS;
    const consistentlySlow = slow && this.previousNavigationSlow;
    this.previousNavigationSlow = slow;
    return (
      consistentlySlow ||
      (this.completionSample !== null && (this.queueBusyMs ?? 0) > SLOW_FRAME_MS)
    );
  }
  hasNavigationPending(): boolean {
    this.pollNavigationFrameMs();
    return this.completionSample !== null;
  }
  pollNavigationFrameMs(): number {
    if (this.disposed) return 0;
    const now = performance.now();
    const sample = this.completionSample;
    if (sample) {
      const status = sample.probe.poll();
      if (status === 'pending') {
        this.queueBusyMs = now - this.completionSampleAt;
      } else {
        this.completionMs = status === 'complete' ? now - sample.start : null;
        if (status === 'unavailable') this.queueBusyMs = null;
        sample.probe.dispose();
        this.completionSample = null;
      }
    }
    return this.navigationCost(now);
  }
  private navigationCost(now: number): number {
    if (this.disposed) return 0;
    if (!this.completionSample && now - this.completionSampleAt > 1000) return Infinity;
    return Math.max(this.navigationCpuMs, this.queueBusyMs ?? Infinity);
  }
  private measureCompletion(start: number): void {
    const submitted = performance.now();
    this.navigationCpuMs = submitted - start;
    if (this.completionSample || submitted - this.completionSampleAt < 250) return;
    this.completionSample = { start, probe: this.gpu.probeCompletion() };
    this.completionSampleAt = submitted;
    this.completionMs = null;
    this.queueBusyMs = 0;
  }
  private resetNavigationTiming(): void {
    this.completionSample?.probe.dispose();
    this.completionSample = null;
    this.completionSampleAt = -Infinity;
    this.completionMs = this.queueBusyMs = null;
    this.navigationCpuMs = 0;
  }
  clearLabels(): void {
    if (this.hasLabels) {
      this.lastPresentation = null;
      this.paintedContent = null;
      this.paintedCommands = [];
      this.bitmapRetained = this.paintedComplete = this.paintedVisible = false;
      this.framePresented = this.frameRetained = false;
    }
    this.hasLabels = false;
    this.gpu.clearLabels();
    this.decoration?.painter.clearLabels();
  }
  setLayerContext(context: LayerPresentationContext | null): void {
    if (this.active && this.context?.[LAYER_BITMAP_KEY]) this.frameContent.push(endNativeLayer);
    this.context = context;
    this.cache.contextFor(context);
    if (this.active && context) {
      const bitmapKey = context[LAYER_BITMAP_KEY];
      this.frameContent.push(...layerFrameKey(context), bitmapKey?.[0] ?? context.revision);
      this.frameVersioned = this.frameVersioned !== false && context.content !== undefined;
    }
  }
  setInteracting(value: boolean): void {
    this.previousNavigationSlow = false;
    this.chunks.setInteracting(value);
    if (!value) this.resetNavigationTiming();
  }
  clearGeometryCache(scope: { sourceId?: string; layerId?: string } = {}): void {
    this.endDeleteWait();
    this.resetNavigationTiming();
    this.lastPresentation = null;
    this.forgetPolygons(scope);
    this.cache.clear(scope);
    this.chunks.clear(scope);
    this.bitmapRetained =
      scope.sourceId !== undefined &&
      scope.layerId === undefined &&
      this.paintedContent !== null &&
      this.paintedComplete &&
      this.paintedVisible;
    if (!this.bitmapRetained) {
      this.paintedContent = null;
      this.paintedComplete = this.paintedVisible = false;
    }
    this.paintedCommands = [];
    this.drawnEntries.clear();
    this.chunks.pin([]);
  }
  setScreenPathFiltering(enabled: boolean): void {
    if (enabled === this.screenPathFiltering) return;
    this.screenPathFiltering = enabled;
    this.clearGeometryCache();
  }
  setTransform(transform: AffineTransform): void {
    this.transform = transform.clone();
  }
  setPixelRatio(ratio: number): void {
    if (!Number.isFinite(ratio) || ratio <= 0) throw new Error('Invalid pixel ratio');
    this.pixelRatio = ratio;
  }
  resize(width: number, height: number): void {
    if (this.disposed) return;
    this.finishFrame();
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    if (!this.paintedVisible || this.paintedContent === null)
      this.gpu.resize(this.width, this.height, this.pixelRatio);
  }
  clear(): void {
    if (this.disposed) return;
    this.finishFrame();
    this.frameStarted = performance.now();
    this.colors.reset();
    this.cache.begin();
    this.chunks.begin(this.cache.stats.bytes);
    this.images.clear();
    this.commands = [];
    this.preparations = [];
    this.passErrors = null;
    this.requestGuards.clear();
    this.imageGuards.clear();
    this.selected = [];
    this.requests = [];
    this.polygonScope = null;
    this.hasViewportPolygon = false;
    this.polygonKeys.clear();
    this.polygonSlots.clear();
    this.polygonFrames = [];
    this.strokeScopes.clear();
    this.context = null;
    this.frameContent = [];
    this.frameVersioned = undefined;
    this.active = true;
    this.frameComplete = false;
    this.framePresented = false;
    this.frameRetained = false;
  }
  finishFrame(): void {
    if (!this.active) return;
    const dimensions = [this.width, this.height, this.pixelRatio].join(':');
    try {
      for (const prepare of this.preparations) prepare();
      this.discardFailedRequests();
      for (const [image, guards] of this.imageGuards)
        if (!guards.some((valid) => valid())) this.images.delete(image);
      for (const scope of this.strokeScopes.values())
        scope.presentation.update(scope.channels.filter((channel) => channel.valid()));
      this.polygonFrames = this.polygonFrames.filter((polygon) => polygon.valid());
      const pending = this.requests.some((request) => !this.chunks.complete(request));
      const compatible = this.requests.every(
        (request) =>
          this.chunks.complete(request) ||
          (!!request.fallback?.length &&
            request.fallback.every(
              (entry) =>
                this.chunks.isResident(entry) &&
                (!entry.meshes.some((mesh) => mesh.compactStroke) ||
                  compactStrokeCompatible(this.transform, entry.screenView)),
            )),
      );
      const camera = this.cameraState();
      const painted = this.paintedContent;
      const sameContent = pending && painted !== null && sameValues(painted, this.frameContent);
      const sameCamera =
        pending && this.paintedCamera !== undefined && sameValues(this.paintedCamera, camera);
      if (
        pending &&
        painted !== null &&
        this.paintedVisible &&
        this.requests.some((request) => this.chunks.pending(request)) &&
        (!this.passErrors || this.passErrors.failedAt === Infinity) &&
        // Compatible chunks can still combine different vertex revisions in one frame.
        ((this.paintedComplete &&
          !sameContent &&
          sameCamera &&
          sameVertexFrame(painted, this.frameContent)) ||
          (!compatible &&
            ((sameContent && (this.paintedComplete || this.bitmapRetained)) ||
              this.canWaitForDelete(painted, camera))))
      ) {
        this.resetNavigationTiming();
        this.bitmapRetained = true;
        this.frameRetained = true;
        return;
      }
      this.endDeleteWait();
      const retained = this.bitmapRetained;
      this.bitmapRetained = false;
      this.drawnEntries.clear();
      this.selected = [];
      for (const command of this.commands) command();
      const states = this.selected.map(commandState);
      const previous = this.lastPresentation;
      const sameCommands =
        previous !== null &&
        states.length === previous.commands.length &&
        states.every((state, i) => state !== null && sameValues(state, previous.commands[i]));
      const completeReplay =
        this.paintedComplete && this.paintedVisible && sameContent && sameCamera && sameCommands;
      const unchanged =
        !retained && previous && sameValues(previous.camera, camera) && sameCommands;
      if (!unchanged) {
        this.resetNavigationTiming();
        this.lastPresentation = null;
        this.gpu.resize(this.width, this.height, this.pixelRatio);
        if (!this.gpu.begin(this.transform)) {
          this.paintedContent = null;
          this.paintedCommands = [];
          return;
        }
        const drawsBefore = this.gpu.stats.drawCalls;
        try {
          this.submit();
        } finally {
          this.gpu.end();
        }
        this.paintedVisible = this.gpu.stats.drawCalls > drawsBefore;
        if (states.every((state): state is unknown[] => state !== null))
          this.lastPresentation = { camera, commands: states };
      }
      this.chunks.pin(
        this.drawnEntries,
        this.polygonFrames.some((polygon) => polygon.presentation.planning),
      );
      this.frameComplete =
        !pending && this.polygonFrames.every((polygon) => polygon.presentation.complete);
      this.framePresented = this.frameComplete || this.paintedVisible;
      this.paintedCommands = this.commands;
      this.paintedContent = this.frameContent.slice();
      this.paintedComplete = this.frameComplete || completeReplay;
      this.paintedDimensions = dimensions;
      this.paintedCamera = camera;
      if (!unchanged) {
        this.chunks.didPresent(performance.now() - this.frameStarted);
        this.measureCompletion(this.frameStarted);
        this.presentation.presented++;
        if (!this.frameComplete) this.presentation.partial++;
        else this.presentation.complete++;
      }
    } catch (error) {
      this.lastPresentation = null;
      this.paintedContent = null;
      this.paintedCommands = [];
      this.chunks.pin([]);
      this.frameComplete = this.framePresented = this.frameRetained = false;
      throw error;
    } finally {
      this.active = false;
      this.commands = [];
      this.preparations = [];
      this.selected = [];
      this.requests = [];
      this.frameContent = [];
      this.frameVersioned = undefined;
      this.strokeScopes.clear();
      for (const [key, polygon] of this.polygons)
        if (!this.polygonKeys.has(key)) {
          polygon.presentation.dispose();
          this.polygons.delete(key);
        }
      this.cache.finish();
      this.chunks.finish();
      for (const image of this.lastImages) if (!this.images.has(image)) this.gpu.forgetImage(image);
      this.lastImages = new Set(this.images);
    }
  }
  private cameraState(): number[] {
    return [
      this.width,
      this.height,
      this.pixelRatio,
      this.transform.mx,
      this.transform.my,
      this.transform.bx,
      this.transform.by,
      ...cameraUniforms(this.transform),
    ];
  }
  private canWaitForDelete(painted: readonly unknown[], camera: readonly number[]): boolean {
    if (
      !this.paintedComplete ||
      !this.paintedCamera ||
      !sameValues(this.paintedCamera, camera) ||
      this.requests.some((request) => this.chunks.failed(request)) ||
      !sameDeleteFrame(painted, this.frameContent)
    )
      return false;

    // Only a lack of geometry progress expires the handoff, not a slow complete rebuild.
    const completed = this.chunks.completedBuilds;
    if (this.deleteWaitBuilds === completed) return this.deleteWait !== 'expired';
    this.endDeleteWait();
    this.deleteWaitBuilds = completed;
    this.deleteWait = setTimeout(() => {
      this.deleteWait = 'expired';
      this.options.invalidate('geometry');
    }, 500);
    return true;
  }
  private endDeleteWait(): void {
    this.deleteWaitBuilds = -1;
    if (this.deleteWait !== undefined && this.deleteWait !== 'expired')
      clearTimeout(this.deleteWait);
    this.deleteWait = undefined;
  }
  renderNavigation(view: AffineTransform, labels: LabelFrame = { key: '', labels: [] }): boolean {
    const start = performance.now();
    if (
      this.disposed ||
      this.bitmapRetained ||
      this.hasViewportPolygon ||
      this.active ||
      this.paintedContent === null ||
      this.paintedDimensions !== [this.width, this.height, this.pixelRatio].join(':')
    )
      return false;
    if (
      [...this.drawnEntries].some(
        (entry) =>
          entry.meshes.some((mesh) => mesh.compactStroke) &&
          !compactStrokeCompatible(view, entry.screenView),
      )
    )
      return false;
    this.lastPresentation = null;
    this.paintedCamera = undefined;
    this.transform = view.clone();
    this.navigationLabels = labels;
    this.drawnEntries.clear();
    const drawsBefore = this.gpu.stats.drawCalls;
    try {
      this.selected = [];
      for (const command of this.paintedCommands) command();
      if (!this.gpu.begin(this.transform)) {
        this.paintedContent = null;
        this.paintedCommands = [];
        return false;
      }
      try {
        this.submit();
      } finally {
        this.gpu.end();
      }
      this.paintedVisible = this.gpu.stats.drawCalls > drawsBefore;
      this.chunks.pin(this.drawnEntries);
      this.presentation.replays++;
      this.measureCompletion(start);
      return true;
    } catch (error) {
      this.lastPresentation = null;
      this.paintedContent = null;
      this.paintedCommands = [];
      throw error;
    } finally {
      this.navigationLabels = undefined;
      this.selected = [];
    }
  }
  private submit(): void {
    for (const command of this.selected) {
      switch (command.kind) {
        case 'mesh':
          if (command.sequence && this.gpu.drawMeshSequence)
            this.gpu.drawMeshSequence(command.draws, command.paint);
          else
            for (const draw of command.draws)
              this.gpu.drawMesh(draw.mesh, command.paint, draw.ranges, draw.indexRanges);
          break;
        case 'icon':
          this.gpu.drawPointIcons(command.mesh, command.icon);
          break;
        case 'image':
          this.gpu.drawImage(
            command.image,
            command.bounds,
            command.opacity,
            command.smoothing,
            command.clip,
            command.immutable,
          );
          break;
        case 'forced':
          command.draw();
          break;
      }
    }
  }
  setRenderPassErrorHandler(report: ((error: unknown) => void) | null): void {
    this.passErrors = report ? { report, next: 0, failedAt: Infinity } : null;
  }
  private passGuard(): () => boolean {
    const errors = this.passErrors;
    const order = errors ? errors.next++ : 0;
    return () => !errors || order < errors.failedAt;
  }
  private record(command: () => void, valid = this.passGuard()): void {
    this.commands.push(() => {
      if (valid()) command();
    });
  }
  private retainImage(image: CanvasImageSource | ImageData): void {
    this.images.add(image);
    const guards = this.imageGuards.get(image) ?? [];
    guards.push(this.passGuard());
    this.imageGuards.set(image, guards);
  }
  private discardFailedRequests(): void {
    this.requests = this.requests.filter((request) => {
      if (this.requestGuards.get(request)?.some((valid) => valid()) !== false) return true;
      this.chunks.cancel(request);
      return false;
    });
  }
  private prepare(resolve: () => CachedGeometry): () => CachedGeometry | undefined {
    const owner = this.context && { ...this.context };
    const errors = this.passErrors;
    const order = errors ? errors.next++ : 0;
    let entry: CachedGeometry | undefined;
    this.preparations.push(() => {
      if (errors && order >= errors.failedAt) return;
      this.cache.contextFor(owner);
      try {
        entry = resolve();
        if (owner?.content === undefined) {
          this.frameContent.push('geometry', entry.key);
          this.frameVersioned = false;
        }
      } catch (error) {
        if (!errors) throw error;
        errors.failedAt = order;
        this.discardFailedRequests();
        errors.report(error);
      } finally {
        this.cache.contextFor(this.context);
      }
    });
    return () => entry;
  }
  private prepareAtInterval(
    arcs: ArcCollection,
    interval: number,
    resolve: () => CachedGeometry,
  ): () => CachedGeometry | undefined {
    return this.prepare(() => {
      const previous = arcs.getRetainedInterval?.() ?? 0;
      arcs.setRetainedInterval?.(interval);
      try {
        return resolve();
      } finally {
        arcs.setRetainedInterval?.(previous);
      }
    });
  }
  private screenPath(paint: MeshPaint): ScreenPathRequest | undefined {
    if (!this.screenPathFiltering || paint.color[3] !== 1 || paint.dash?.length || paint.arrow)
      return;
    return {
      view: screenPathFrame(
        this.transform,
        this.context?.bounds ?? [-180, -90, 180, 90],
        this.pixelRatio,
      ),
      width: this.width,
      height: this.height,
      pixelRatio: this.pixelRatio,
      initialScale: 0,
      smallArcs: false,
      halfPixel: true,
      cull: false,
      padding: 8,
      revision: this.context?.revision ?? 0,
    };
  }
  private chunked(
    input: Omit<GeometryInput, 'bounds' | 'interval'>,
    paint: MeshPaint,
    icon?: PointIcon,
  ): boolean {
    if (this.polygonScope?.immediate) return false;
    paint = copyPaint(paint);
    if (icon) icon = copyIcon(icon);
    const owner = this.context;
    if (!owner || (input.kind === 'arrow' && !input.shapes)) return false;
    const large =
      input.kind === 'point'
        ? (input.ids?.length ?? input.shapes?.length ?? 0) >= 50_000
        : (input.arcs?.getPointCount?.() ?? 0) >= 100_000;
    if (!large || (input.filter && !arcVisibilityKey(input.arcs!, input.filter))) return false;
    this.rememberPaint(paint);
    if (icon) this.rememberIcon(icon);
    const valid = this.passGuard();
    const view = this.transform;
    const sourcePath = input.kind === 'path' && owner.sourceSelection;
    const wholeLayer = sourcePath && !input.forward;
    const visibility = input.arcs && arcVisibilityKey(input.arcs, input.filter);
    const bounds = owner.bounds ?? ([-180, -90, 180, 90] as const);
    const screen = input.kind === 'path' ? this.screenPath(paint) : undefined;
    const viewBounds = groundBounds(
      this.transform,
      this.width,
      this.height,
      Math.max(8, (paint.width ?? 1) * 4 + 2, paint.radius ?? 0, icon?.radius ?? 0),
    );
    const request = this.chunks.request(
      {
        ...input,
        wholeLayer,
        filter:
          wholeLayer && visibility
            ? arcVisibilityFilter(input.arcs!, visibility[0], null)
            : input.filter,
        sourceSelection: owner.sourceSelection,
        ordered: !!icon || input.ordered,
        spatialOrder:
          !!wholeLayer &&
          !screen &&
          !input.ordered &&
          !icon &&
          this.gpu.strokeBatchingEnabled &&
          useMsaaPath(paint, this.gpu.pathMode, this.gpu.pathRendering.samples),
        compactStroke:
          input.kind === 'path' &&
          this.gpu.compactStrokesEnabled !== false &&
          useMsaaPath(paint, this.gpu.pathMode, this.gpu.pathRendering.samples) &&
          (!screen || compactStrokeCompatible(view, screen.view)),
        screen,
        bounds,
        viewBounds: wholeLayer ? undefined : viewBounds,
        storageBounds: input.kind === 'fill' ? fillStorageBounds(viewBounds, bounds) : undefined,
        interval: input.arcs?.getRetainedInterval?.() ?? 0,
      },
      {
        id: owner.id,
        sourceId: owner.sourceId,
        revision: owner.revision,
        sourceSelection: owner.sourceSelection,
        vertexEdits: owner[LAYER_VERTEX_EDITS],
        content: JSON.stringify([
          owner.content,
          paint.color,
          paint.radius,
          paint.filled,
          paint.marker,
          paint.dash?.map((length) => Number((length / (paint.width || 1)).toPrecision(12))),
          paint.arrow,
          icon && { ...icon, asset: this.chunks.identity(icon.asset.image) },
        ]),
      },
    );
    if (owner.content === undefined) {
      this.frameContent.push('geometry', request);
      this.frameVersioned = false;
    }
    this.requests.push(request);
    const guards = this.requestGuards.get(request) ?? [];
    guards.push(valid);
    this.requestGuards.set(request, guards);
    if (icon) this.retainImage(icon.asset.image);
    const drawEntries = (
      entries: readonly GeometryEntry[],
      members?: ReadonlyMap<GeometryEntry, ReadonlySet<number> | undefined>,
    ) => {
      if (!valid()) return;
      let batch: MeshDraw[] = [],
        batchPaint: MeshPaint | undefined,
        basis = '';
      let strokeBounds: readonly [number, number, number, number] | undefined;
      const flush = () => {
        if (batch.length && batchPaint) {
          this.selected.push({ kind: 'mesh', draws: batch, paint: batchPaint, sequence: true });
        }
        batch = [];
      };
      for (const entry of entries) {
        const nextBasis = entry.screenSpace ? (entry.screenView?.join(':') ?? 'screen') : 'source';
        if (nextBasis !== basis) {
          flush();
          basis = nextBasis;
          let rangeView = this.transform;
          if (entry.screenSpace && entry.screenView) {
            const old = new AffineTransform(...entry.screenView);
            const [x, y] = this.transform.project(...old.unproject(0, 0));
            rangeView = new AffineTransform(
              this.transform.mx / old.mx,
              this.transform.my / old.my,
              x,
              y,
            );
          }
          strokeBounds = groundBounds(
            rangeView,
            this.width,
            this.height,
            Math.max(8, (paint.width ?? 1) * 4 + 2),
          );
        }
        const currentPaint = {
          ...paint,
          screenSpace: entry.screenSpace,
          screenView: entry.screenView,
        };
        batchPaint = currentPaint;
        for (let i = 0; i < entry.meshes.length; i++) {
          const mesh = entry.meshes[i];
          if (mesh.compactStroke && !compactStrokeCompatible(this.transform, entry.screenView))
            continue;
          this.drawnEntries.add(entry);
          if (icon) {
            flush();
            this.selected.push({ kind: 'icon', mesh, icon });
          } else {
            const index = entry.ranges[i];
            const range =
              entry.screenSpace &&
              (!index?.data.envelopeHalfWidths ||
                !compactStrokeCompatible(this.transform, entry.screenView))
                ? undefined
                : index?.selectBounds(strokeBounds!);
            const fill = entry.fillRanges[i]?.select(this.transform, this.width, this.height);
            const owners = members?.get(entry);
            const selected =
              owners && entry.memberRanges?.[i]
                ? selectPathMembers(
                    entry.memberRanges[i]!,
                    entry.job.members,
                    owners,
                    range?.ranges,
                  )
                : range?.ranges;
            batch.push({ mesh, ranges: selected, indexRanges: fill?.ranges });
          }
        }
      }
      flush();
    };
    if (sourcePath && !this.polygonScope) {
      const key = JSON.stringify(['stroke', owner.sourceId, owner.id]);
      let scope = this.strokeScopes.get(key);
      if (!scope) {
        const signature = JSON.stringify([
          owner.revision,
          owner.content,
          this.chunks.identity(input.shapes),
          this.chunks.identity(owner.bounds),
        ]);
        let layer = this.polygons.get(key);
        if (layer?.signature !== signature) {
          layer?.presentation.dispose();
          layer = {
            signature,
            sourceId: owner.sourceId,
            layerId: owner.id,
            presentation: new PolygonPresentation(input.shapes ?? [], {
              atomic: true,
              ready: (entry) =>
                this.chunks.isResident(entry) &&
                (!entry.meshes.some((mesh) => mesh.compactStroke) ||
                  compactStrokeCompatible(this.transform, entry.screenView)),
              complete: (pending) => this.chunks.complete(pending),
              invalidate: () => this.options.invalidate('geometry'),
              report: this.options.report,
            }),
          };
          this.polygons.set(key, layer);
        }
        scope = { channels: [], presentation: layer.presentation };
        this.strokeScopes.set(key, scope);
        this.polygonKeys.add(key);
        const active = () => scope!.channels.some((channel) => channel.valid());
        this.polygonFrames.push({ presentation: layer.presentation, valid: active });
        this.record(() => layer!.presentation.draw(), active);
      }
      scope.channels.push({
        valid,
        key: JSON.stringify([request.owner.content, request.slot]),
        order: scope.channels.length,
        request,
        draw: (entries) => {
          if (!valid()) return;
          for (const entry of entries) this.drawnEntries.add(entry);
          drawEntries(entries);
        },
      });
      return true;
    }
    if (this.polygonScope) {
      const order = this.polygonScope.order;
      this.polygonScope.channels.push({
        key: JSON.stringify([order, request.input.kind, request.owner.content]),
        order,
        request,
        draw: (entries, members) => {
          if (!valid()) return;
          for (const entry of entries) this.drawnEntries.add(entry);
          drawEntries(entries, members);
        },
      });
    }
    this.record(() => drawEntries(this.chunks.drawable(request)), valid);
    return true;
  }
  private draw(resolve: () => CachedGeometry | undefined, paint: MeshPaint): void {
    paint = copyPaint(paint);
    this.rememberPaint(paint);
    this.record(() => {
      const entry = resolve();
      if (!entry?.mesh) return;
      const selection = !entry.screenView
        ? entry.ranges?.select(
            this.transform,
            this.width,
            this.height,
            Math.max(8, (paint.width ?? 1) * 4 + 2),
          )
        : undefined;
      this.selected.push({
        kind: 'mesh',
        draws: [{ mesh: entry.mesh, ranges: selection?.ranges }],
        paint: entry.screenView
          ? { ...paint, screenSpace: true, screenView: entry.screenView }
          : paint,
      });
    });
  }
  private rememberPaint(paint: MeshPaint): void {
    this.frameContent.push(
      'paint',
      JSON.stringify([
        paint.color,
        paint.width,
        paint.radius,
        paint.filled,
        paint.marker,
        paint.dash,
        paint.arrow,
      ]),
    );
  }
  private rememberIcon(icon: PointIcon): void {
    this.frameContent.push(
      'icon',
      icon.asset.image,
      JSON.stringify([
        icon.asset.width,
        icon.asset.height,
        icon.color,
        icon.rect,
        icon.size,
        icon.anchor,
        icon.offset,
        icon.angle,
        icon.tint,
      ]),
    );
  }

  drawPoints(shapes: Shapes, style: PointStyle, ids?: Uint32Array, components?: Uint32Array): void {
    if (!this.active || style.radius === 0) return;
    if (
      this.chunked(
        { kind: 'point', shapes, ids, components },
        {
          color: this.colors.resolve(style.color, 'primary'),
          radius: style.radius ?? 4,
          width: 1,
          filled: style.fill !== false,
          marker: markerVertices(style.shape),
        },
      )
    )
      return;
    ids = ids?.slice();
    components = components?.slice();
    const entry = this.prepare(() =>
      this.cache.get(
        { references: [shapes], values: ['point'], selections: [ids, components] },
        () => pointsFromShapes(shapes, ids, components),
      ),
    );
    this.draw(entry, {
      color: this.colors.resolve(style.color, 'primary'),
      radius: style.radius ?? 4,
      width: 1,
      filled: style.fill !== false,
      marker: markerVertices(style.shape),
    });
  }
  drawPointIcons(
    shapes: Shapes,
    icon: PointIcon,
    ids?: Uint32Array,
    components?: Uint32Array,
  ): void {
    if (!this.active) return;
    if (this.chunked({ kind: 'point', shapes, ids, components }, { color: [1, 1, 1, 1] }, icon))
      return;
    ids = ids?.slice();
    components = components?.slice();
    const entry = this.prepare(() =>
      this.cache.get(
        { references: [shapes], values: ['point'], selections: [ids, components] },
        () => pointsFromShapes(shapes, ids, components),
      ),
    );
    icon = copyIcon(icon);
    this.rememberIcon(icon);
    this.retainImage(icon.asset.image);
    this.record(() => {
      const mesh = entry()?.mesh;
      if (mesh) this.selected.push({ kind: 'icon', mesh, icon });
    });
  }
  clearIcons(): void {}
  forgetImage(image: CanvasImageSource | ImageData): void {
    this.lastPresentation = null;
    this.gpu.forgetImage(image);
    this.images.delete(image);
    this.lastImages.delete(image);
  }
  drawPaths(
    shapes: Shapes,
    style: StrokeStyle,
    arcs: ArcCollection,
    filter?: (id: number) => boolean,
    ids?: Uint32Array,
    revision?: number,
  ): void {
    this.drawShapePaths(shapes, style, arcs, filter, ids, revision, false);
  }
  drawOutlinePaths(
    shapes: Shapes,
    style: StrokeStyle,
    arcs: ArcCollection,
    filter?: (id: number) => boolean,
    ids?: Uint32Array,
    revision?: number,
  ): void {
    this.drawShapePaths(shapes, style, arcs, filter, ids, revision, true);
  }
  private drawShapePaths(
    shapes: Shapes,
    style: StrokeStyle,
    arcs: ArcCollection,
    filter: ((id: number) => boolean) | undefined,
    ids: Uint32Array | undefined,
    revision: number | undefined,
    forward: boolean,
  ): void {
    if (!this.active || style.width === 0) return;
    if (
      this.chunked(
        {
          kind: style.dashType === 'arrow-dot' ? 'arrow' : 'path',
          arcs,
          shapes,
          filter,
          ids,
          forward,
        },
        this.arcPaint(style),
      )
    )
      return;
    ids = ids?.slice();
    style = { ...style, dash: style.dash?.slice() };
    const screen = this.screenPath(this.arcPaint(style));
    const entry = this.preparedArcs(
      arcs,
      filter,
      {
        references: [arcs, shapes],
        values: [
          style.dashType === 'arrow-dot' ? 'shape-arrows' : 'shape-paths',
          forward ? 'forward' : 'signed',
          arcs.size(),
          shapes.length,
          arcs.getRetainedInterval?.() ?? 0,
          revision,
        ],
        selections: [ids],
      },
      () => {
        const ordered = arcIdsFromShapes(shapes, ids);
        if (forward) for (let i = 0; i < ordered.length; i++) ordered[i] = absArcId(ordered[i]);
        const prepared = this.arcJob(arcs, style, filter, ordered, undefined, screen);
        prepared.key = { ...prepared.key, values: [...prepared.key.values, revision] };
        return prepared;
      },
      screen,
    );
    this.paintArcs(entry, style);
  }
  drawArcs(
    arcs: ArcCollection,
    style: StrokeStyle,
    filter?: (id: number) => boolean,
    arcIds?: Uint32Array | Int32Array,
    arrow?: ArrowDotPathOptions,
  ): void {
    if (!this.active || style.width === 0) return;
    const hasArrow = style.dashType === 'arrow-dot';
    if (
      this.chunked(
        {
          kind: hasArrow ? 'arrow' : 'path',
          arcs,
          filter,
          ...(hasArrow && arrow
            ? { shapes: arrow.shapes, ids: arrow.shapeIndices }
            : { ids: arcIds }),
        },
        this.arcPaint(style),
      )
    )
      return;
    arcIds = arcIds?.slice();
    if (arrow) arrow = { ...arrow, shapeIndices: arrow.shapeIndices?.slice() };
    style = { ...style, dash: style.dash?.slice() };
    const screen = this.screenPath(this.arcPaint(style));
    const entry = this.preparedArcs(
      arcs,
      filter,
      {
        references: [arcs, hasArrow ? arrow?.shapes : undefined],
        values: [
          hasArrow ? 'arrow' : 'path',
          arcs.size(),
          arcs.getRetainedInterval?.() ?? 0,
          hasArrow ? arrow?.geometryRevision : undefined,
        ],
        selections: [arcIds, arrow?.shapeIndices],
      },
      () => this.arcJob(arcs, style, filter, arcIds, arrow, screen),
      screen,
    );
    this.paintArcs(entry, style);
  }
  private preparedArcs(
    arcs: ArcCollection,
    filter: ((id: number) => boolean) | undefined,
    key: GeometryKey,
    prepare: () => PreparedGeometry,
    screen?: ScreenPathRequest,
  ): () => CachedGeometry | undefined {
    const interval = arcs.getRetainedInterval?.() ?? 0;
    const visibility = arcVisibilityKey(arcs, filter);
    if (filter && !visibility) {
      const prepared = prepare();
      return this.prepareAtInterval(arcs, interval, () =>
        this.cache.get(prepared.key, prepared.build),
      );
    }
    return this.prepareAtInterval(arcs, interval, () =>
      this.cache.getPrepared(
        {
          ...key,
          values: [
            ...key.values,
            filter ? 'viewport' : 'unfiltered',
            ...(visibility ?? []),
            screen ? 'screen' : 'source',
            ...(screen?.view ?? []),
            screen?.pixelRatio,
          ],
        },
        prepare,
      ),
    );
  }
  private arcJob(
    arcs: ArcCollection,
    style: StrokeStyle,
    filter?: (id: number) => boolean,
    arcIds?: Uint32Array | Int32Array,
    arrow?: ArrowDotPathOptions,
    screen?: ScreenPathRequest,
  ): PreparedGeometry {
    const hasArrow = style.dashType === 'arrow-dot';
    const storage = new Int32Array(arcIds?.length ?? arcs.size());
    let count = 0;
    for (let i = 0; i < storage.length; i++) {
      const id = (arcIds?.[i] ?? i) | 0;
      if (!filter || filter(absArcId(id))) storage[count++] = id;
    }
    const ordered = count === storage.length ? storage : storage.subarray(0, count);
    const paths = function* (): Generator<readonly Point[]> {
      if (hasArrow && arrow) {
        for (let k = 0, count = arrow.shapeIndices?.length ?? arrow.shapes.length; k < count; k++)
          for (const part of arrow.shapes[arrow.shapeIndices?.[k] ?? k] ?? [])
            yield readPart(arcs, part);
      } else for (const id of ordered) yield readPart(arcs, [id]);
    };
    return {
      key: {
        references: [arcs, hasArrow ? arrow?.shapes : undefined],
        values: [
          hasArrow ? 'arrow' : 'path',
          arcs.getRetainedInterval?.() ?? 0,
          hasArrow ? arrow?.geometryRevision : undefined,
          screen ? 'screen' : 'source',
          ...(screen?.view ?? []),
          screen?.pixelRatio,
        ],
        selections: [ordered, arrow?.shapeIndices],
      },
      build: () => {
        if (hasArrow) return lineGeometry(paths());
        if (!screen) return pathGeometry(paths());
        const list = Array.from(paths());
        const coordinates = new Float64Array(list.reduce((n, p) => n + p.length * 2, 0));
        const offsets = new Uint32Array(list.length + 1);
        let cursor = 0;
        for (let i = 0; i < list.length; i++) {
          offsets[i] = cursor / 2;
          for (const point of list[i]) {
            coordinates[cursor++] = point[0];
            coordinates[cursor++] = point[1];
          }
        }
        offsets[list.length] = cursor / 2;
        const filtered = flatScreenPathGeometry(coordinates, offsets, screen);
        return filtered.screenSpace
          ? { ...filtered.geometry, screenView: screen.view }
          : filtered.geometry;
      },
    };
  }
  private paintArcs(entry: () => CachedGeometry | undefined, style: StrokeStyle): void {
    this.draw(entry, this.arcPaint(style));
  }
  private arcPaint(style: StrokeStyle): MeshPaint {
    return {
      color: this.colors.resolve(style.color, 'foreground'),
      width: style.width ?? 1,
      dash: style.dash,
      ...(style.dashType === 'arrow-dot'
        ? { arrow: { spacing: style.arrowSpacing ?? 32, size: style.arrowSize ?? 6 } }
        : {}),
    };
  }
  private forgetPolygons(scope: { sourceId?: string; layerId?: string } = {}): void {
    this.sparseDeleteSelections = new WeakMap();
    for (const [key, polygon] of this.polygons) {
      if (
        scope.layerId !== undefined
          ? polygon.layerId !== scope.layerId
          : scope.sourceId !== undefined && polygon.sourceId !== scope.sourceId
      )
        continue;
      polygon.presentation.dispose();
      this.polygons.delete(key);
    }
  }
  private sparseDeletePolygon(
    shapes: Shapes,
    arcs: ArcCollection,
    options: PolygonDrawOptions,
  ): Shapes | null {
    const owner = this.context;
    const bitmap = owner?.[LAYER_BITMAP_KEY];
    const width = options.stroke?.width ?? 0;
    if (
      !owner?.sourceSelection ||
      owner.geometryLod ||
      !bitmap?.[0].followsFeatureDelete ||
      bitmap[1]?.geometry_type !== 'polygon' ||
      bitmap[1].shapes !== shapes ||
      !options.viewBBox ||
      options.shapeIndices ||
      options.styleBuckets ||
      (options.fill?.opacity ?? 1) <= 0 ||
      (options.stroke && (!Number.isFinite(width) || width <= 0)) ||
      options.stroke?.dash?.length ||
      (options.stroke?.dashType && options.stroke.dashType !== 'solid') ||
      perspectiveActive(this.transform) ||
      (arcs.getRetainedInterval?.() ?? 0) !== 0
    )
      return null;
    const filterKey = [0, ...options.viewBBox];
    for (const filter of [options.fillFilter, options.strokeFilter]) {
      const key = arcVisibilityKey(arcs, filter);
      if (filter && (!key || !sameValues(key, filterKey))) return null;
    }
    const padding = Math.max(8, width * 4 + 2);
    const bounds = groundBounds(this.transform, this.width, this.height, padding);
    if (!bounds.every(Number.isFinite) || bounds[0] >= bounds[2] || bounds[1] >= bounds[3])
      return null;
    const [revision, , style] = bitmap;
    const { mx: scaleX, my: scaleY } = this.transform;
    let selections = this.sparseDeleteSelections.get(revision);
    const cached = selections?.get(owner.id);
    if (
      cached?.revision === owner.revision &&
      cached.shapes === shapes &&
      cached.arcs === arcs &&
      cached.style === style
    ) {
      if (cached.visible === null || cached.scaleX !== scaleX || cached.scaleY !== scaleY)
        return null;
      const [xmin, ymin, xmax, ymax] = cached.coverage;
      if (xmin <= bounds[0] && ymin <= bounds[1] && xmax >= bounds[2] && ymax >= bounds[3])
        return cached.visible;
    } else {
      if (!this.paintedCamera || !sameValues(this.paintedCamera, this.cameraState())) return null;
      const prefix = layerFrameKey(owner);
      if (
        !this.paintedContent?.some((value, i, previous) => {
          if (value !== beginLayer) return false;
          const old = previous[i + prefix.length];
          return (
            old instanceof LayerBitmapRevision &&
            old !== revision &&
            old.deleteSeries === revision.deleteSeries &&
            prefix.every((part, j) => part === previous[i + j])
          );
        })
      )
        return null;
    }
    const coverage = groundBounds(
      this.transform,
      this.width,
      this.height,
      padding + Math.min(this.width, this.height) * 0.08,
    );
    if (!coverage.every(Number.isFinite)) return null;
    const visible = sparsePolygonShapes(shapes, arcs, coverage);
    if (!selections) {
      selections = new Map();
      this.sparseDeleteSelections.set(revision, selections);
    }
    selections.set(owner.id, {
      revision: owner.revision,
      shapes,
      arcs,
      style,
      scaleX,
      scaleY,
      coverage,
      visible,
    });
    return visible;
  }
  drawPolygon(shapes: Shapes, arcs: ArcCollection, options: PolygonDrawOptions): void {
    if (!this.active) return;
    const valid = this.passGuard();
    const sparse = options.fill ? this.sparseDeletePolygon(shapes, arcs, options) : null;
    if (sparse) shapes = sparse;
    const strokeFilter = sparse ? undefined : options.strokeFilter;
    const paired =
      !!options.fill && (options.fill.opacity ?? 1) > 0 && (options.stroke?.width ?? 0) > 0;
    const start = this.commands.length;
    const previousScope = this.polygonScope;
    const scope =
      paired || sparse
        ? { channels: [] as PolygonChannel[], order: 0, immediate: sparse !== null }
        : null;
    this.polygonScope = scope;
    try {
      const hasGeometry = sparse?.length !== 0;
      if (options.fill && hasGeometry)
        this.drawPolygonFill(
          shapes,
          arcs,
          options.fill.color,
          options.fillFilter,
          options.fill.opacity,
          options,
        );
      const style = options.stroke;
      if (style && (style.width ?? 0) > 0 && hasGeometry) {
        if (scope) scope.order = Number.MAX_SAFE_INTEGER;
        if (style.dashType === 'arrow-dot') {
          this.drawArcs(arcs, style, strokeFilter, undefined, {
            shapes: shapes as readonly (PathShape | null | undefined)[],
            shapeIndices: options.shapeIndices,
            cacheKey: JSON.stringify([this.context?.sourceId, this.context?.id]),
            geometryRevision: options.geometryRevision ?? 0,
          });
        } else
          this.drawOutlinePaths(
            shapes,
            style,
            arcs,
            strokeFilter,
            options.shapeIndices,
            options.geometryRevision,
          );
      }
    } finally {
      this.polygonScope = previousScope;
    }
    if (!scope) return;
    const completeCall = this.passGuard();
    if (
      sparse ||
      options.strokeFilter ||
      options.shapeIndices ||
      options.viewBBox ||
      scope.channels.length
    ) {
      this.preparations.push(() => {
        if (completeCall()) this.hasViewportPolygon = true;
      });
    }
    if (!scope.channels.length) return;
    const commands = this.commands.splice(start);
    if (scope.channels.length !== commands.length || !this.context) {
      this.record(() => {
        if (
          !completeCall() ||
          scope.channels.every((channel) => this.chunks.complete(channel.request))
        )
          for (const command of commands) command();
      }, valid);
      return;
    }
    const owner = this.context;
    const family = JSON.stringify([owner.sourceId, owner.id, this.chunks.identity(shapes)]);
    const slot = this.polygonSlots.get(family) ?? 0;
    this.polygonSlots.set(family, slot + 1);
    const key = family + ':' + slot;
    const atomic = !scope.channels.every(
      (channel) => channel.request.input.sourceSelection === true,
    );
    const signature = JSON.stringify([
      owner.revision,
      owner.content,
      atomic,
      this.chunks.identity(owner.bounds ?? arcs),
      arcs.size(),
      options.fill,
      options.styleBuckets?.colors,
      options.stroke?.color,
      options.stroke?.dashType,
      options.stroke?.arrowSpacing,
      options.stroke?.arrowSize,
    ]);
    let polygon = this.polygons.get(key);
    if (polygon?.signature !== signature) {
      polygon?.presentation.dispose();
      polygon = {
        signature,
        sourceId: owner.sourceId,
        layerId: owner.id,
        presentation: new PolygonPresentation(shapes, {
          atomic,
          ready: (entry) =>
            this.chunks.isResident(entry) &&
            (!entry.meshes.some((mesh) => mesh.compactStroke) ||
              compactStrokeCompatible(this.transform, entry.screenView)),
          complete: (request) => this.chunks.complete(request),
          invalidate: () => this.options.invalidate('geometry'),
          report: this.options.report,
        }),
      };
      this.polygons.set(key, polygon);
    }
    this.polygonKeys.add(key);
    this.polygonFrames.push({ presentation: polygon.presentation, valid: completeCall });
    polygon.presentation.update(scope.channels);
    this.record(() => {
      if (completeCall()) polygon!.presentation.draw();
      else for (const command of commands) command();
    }, valid);
  }
  drawPolygonFill(
    shapes: Shapes,
    arcs: ArcCollection,
    color: string,
    _filter?: (id: number) => boolean,
    opacity = 1,
    options: PolygonFillOptions = {},
  ): void {
    if (!this.active || opacity <= 0) return;
    const paintBucket = (ids: Uint32Array | undefined, fill: string, order = 0) => {
      if (this.polygonScope) this.polygonScope.order = order;
      if (ids?.length === 0) return;
      const chunkColor = [...this.colors.resolve(fill, 'muted')] as MeshPaint['color'];
      chunkColor[3] *= Math.max(0, Math.min(1, opacity));
      if (this.chunked({ kind: 'fill', shapes, arcs, ids }, { color: chunkColor })) return;
      ids = ids?.slice();
      const interval = arcs.getRetainedInterval?.() ?? 0;
      const features = function* (): Generator<readonly (readonly Point[])[]> {
        for (let k = 0, n = ids?.length ?? shapes.length; k < n; k++) {
          const shape = shapes[ids?.[k] ?? k] as PathShape | null | undefined;
          if (shape) yield shape.map((part) => readPart(arcs, part));
        }
      };
      const entry = this.prepareAtInterval(arcs, interval, () =>
        this.cache.get(
          {
            references: [shapes, arcs],
            values: ['fill', interval],
            selections: [ids],
          },
          () => polygonGeometry(features()),
        ),
      );
      const rgba = [...this.colors.resolve(fill, 'muted')] as MeshPaint['color'];
      rgba[3] *= Math.max(0, Math.min(1, opacity));
      this.draw(entry, { color: rgba });
    };
    if (options.styleBuckets)
      options.styleBuckets.buckets.forEach((ids, i) =>
        paintBucket(ids, options.styleBuckets!.colors[i], i),
      );
    else paintBucket(options.shapeIndices, color);
  }
  drawRasterImage(
    image: CanvasImageSource,
    bounds: Rect,
    opacity = 1,
    smoothing = true,
    clip?: Rect,
    immutable = false,
  ): void {
    if (!this.active) return;
    this.retainImage(image);
    const command: DrawCommand = {
      kind: 'image',
      image,
      bounds: [...bounds],
      opacity,
      smoothing,
      clip: clip && [...clip],
      immutable,
    };
    this.frameContent.push(...(commandState(command) ?? [Symbol()]));
    this.record(() => this.selected.push(command));
  }
  drawRasterPixels(
    pixels: ImageData,
    bounds: Rect,
    opacity = 1,
    smoothing = true,
    clip?: Rect,
    immutable = false,
  ): void {
    if (!this.active) return;
    this.retainImage(pixels);
    const command: DrawCommand = {
      kind: 'image',
      image: pixels,
      bounds: [...bounds],
      opacity,
      smoothing,
      clip: clip && [...clip],
      immutable,
    };
    this.frameContent.push(...(commandState(command) ?? [Symbol()]));
    this.record(() => this.selected.push(command));
  }
  drawLabels(frame: LabelFrame): void {
    if (!this.active) return;
    this.hasLabels = true;
    this.frameContent.push('labels', this.frameVersioned ? null : frame.key);
    this.record(() =>
      this.selected.push({
        kind: 'forced',
        draw: () => this.gpu.drawLabels(this.navigationLabels ?? frame),
      }),
    );
  }
  private decorate(draw: (painter: CanvasPainter) => void): void {
    if (!this.active) return;
    this.frameContent.push(Symbol());
    this.record(() => this.selected.push({ kind: 'forced', draw: () => this.decorateNow(draw) }));
  }
  private decorateNow(draw: (painter: CanvasPainter) => void): void {
    if (!this.decoration) {
      const canvas = this.canvas.ownerDocument.createElement('canvas');
      this.decoration = { canvas, painter: new CanvasPainter(canvas) };
    }
    const { canvas, painter } = this.decoration;
    painter.setPixelRatio(this.pixelRatio);
    painter.resize(this.width, this.height);
    painter.setTransform(this.transform);
    painter.clear();
    draw(painter);
    const a = this.transform.unproject(0, this.height),
      b = this.transform.unproject(this.width, 0);
    this.images.add(canvas);
    this.gpu.drawImage(canvas, [a[0], a[1], b[0], b[1]], 1, false);
  }
  drawVertexDots(shapes: Shapes, arcs: ArcCollection, style: VertexDotStyle): void {
    this.decorate((p) => p.drawVertexDots(shapes, arcs, style));
  }
  drawVertexBand(band: { x0: number; y0: number; x1: number; y1: number }): void {
    this.decorate((p) => p.drawVertexBand(band));
  }
  drawDrawingOverlay(state: DrawOverlayState): void {
    this.decorate((p) => p.drawDrawingOverlay(state));
  }
  drawMeasurementOverlay(
    state: MeasurementOverlayState,
    resolveText?: MeasurementTextResolver,
  ): void {
    this.decorate((p) => p.drawMeasurementOverlay(state, resolveText));
  }
  get closed(): Promise<void> {
    return this.chunks.closed;
  }
  dispose(): void {
    if (this.disposed) {
      this.chunks.dispose();
      return;
    }
    this.disposed = true;
    this.endDeleteWait();
    this.resetNavigationTiming();
    this.active = false;
    this.commands = this.paintedCommands = [];
    this.preparations = [];
    this.passErrors = null;
    this.requestGuards.clear();
    this.imageGuards.clear();
    this.selected = [];
    this.lastPresentation = null;
    this.requests = [];
    this.strokeScopes.clear();
    this.polygonScope = null;
    this.forgetPolygons();
    this.polygonFrames = [];
    this.polygonKeys.clear();
    this.polygonSlots.clear();
    this.context = null;
    this.drawnEntries.clear();
    this.paintedContent = null;
    this.frameContent = [];
    this.frameVersioned = undefined;
    const errors: unknown[] = [];
    for (const cleanup of [
      () => this.chunks.dispose(),
      () => this.cache.clear(),
      () => this.colors.dispose(),
      () => this.gpu.dispose(),
      () => this.decoration?.painter.dispose(),
    ]) {
      try {
        cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    if (this.decoration) {
      this.decoration.canvas.width = this.decoration.canvas.height = 0;
      this.decoration = null;
    }
    this.images.clear();
    this.lastImages.clear();
    if (errors.length) throw new AggregateError(errors, 'Luma painter cleanup failed');
  }
}
