import { projectPointOnSegment } from '../../../domain/geo/segment-projection';
import { bindEditorKeydown } from '../edit-keyboard';
import type { Handler, HandlerResult, NormalizedPointerEvent } from '../handler';
import { getHandlerManager } from '../handler-manager';
import type { DrawOverlaySnapKind } from '../../rendering/painter';
import { getLayerId } from '../../../domain/source/layer-utils';
import { createLayerRecord } from '../../../domain/source/create-layer';
import type { MutableTopologySource } from '../../../domain/source/source';
import { FeatureCreateCommand } from '../../../domain/edit/commands/feature-create';
import type {
  MapshaperLayer,
  ArcCollection,
  FeatureShape,
  PathShape,
} from '../../../shared/types/mapshaper-types';
import { getDefaultMapshaperAdapter } from '../../../integrations/mapshaper/adapter';
import type { EditHandlerHost } from './edit-handler-host';
import { EMAP_THEME_COLORS } from '../../../shared/theme-colors';
import { markShapeCountChanged } from '../../../domain/edit/commands/_shared';
import { suspendSourcePreviews } from '../../../domain/edit/edit-previews';
import { Err } from '../../../shared/op-result';
import { resolveLayerInList } from '../../map/layer-registry';
import { validatePolygon } from '../../map/ops/geometry-2d';
import { SplitGeometryValidationError } from '../../map/ops/split-selected-error';

export type DrawGeometryType = 'polygon' | 'polyline' | 'point';

export interface DrawFeatureOptions {
  /** Target source ID where new features will be added */
  source: string;
  /** Target layer name within the source (optional, defaults to first matching geometry layer) */
  sourceLayer?: string;
  /** Geometry type to draw */
  type: DrawGeometryType;
  /** Pixel threshold for vertex snapping (default: 10) */
  snapThreshold?: number;
  /**
   * Sources to snap against. Defaults to `[options.source]` so the existing
   * single-source behaviour is preserved when omitted. Pass `['a', 'b']` to
   * also snap onto another source (e.g. drawing in source A while tracing
   * along reference data in source B).
   */
  snapSources?: string[];
  /** Enable vertex snap (default `true`). */
  snapToVertex?: boolean;
  /**
   * Enable edge snap — perpendicular projection onto an arc segment
   * (default `true`). Disable to restrict snap to existing vertices only.
   */
  snapToEdge?: boolean;
  /** CSS color for the drawing line (default: `EMAP_THEME_COLORS.primary`) */
  drawColor?: string;
}

interface ControlledDrawing {
  readonly options: DrawFeatureOptions;
  finish(): void;
}

interface DrawControlActivation {
  release(): boolean;
  onModeExit?: () => void;
}

const controlledDrawings = new WeakMap<Handler<DrawFeatureOptions>, ControlledDrawing>();

/** @internal Starts a drawing owned by one control and returns its release handle. */
export function activateDrawFeatureControl(
  handler: Handler<DrawFeatureOptions>,
  options: DrawFeatureOptions,
  onEnd: () => void,
): DrawControlActivation | undefined {
  const previous = controlledDrawings.get(handler);
  if (handler.isEnabled()) handler.disable();
  previous?.finish();
  if (handler.isEnabled() || controlledDrawings.has(handler)) return;

  const builtin = handler instanceof DrawFeatureHandler;
  if (!builtin) handler.setOptions(options);
  const drawing: ControlledDrawing = {
    options: { ...options },
    finish() {
      if (controlledDrawings.get(handler) !== drawing) return;
      controlledDrawings.delete(handler);
      onEnd();
    },
  };
  controlledDrawings.set(handler, drawing);
  try {
    handler.enable();
  } catch (error) {
    drawing.finish();
    throw error;
  }
  if (!handler.isEnabled()) drawing.finish();
  if (controlledDrawings.get(handler) !== drawing) return;

  return {
    release() {
      if (controlledDrawings.get(handler) !== drawing) return false;
      const enabled = handler.isEnabled();
      if (enabled) handler.disable();
      drawing.finish();
      return enabled;
    },
    onModeExit: builtin ? undefined : () => drawing.finish(),
  };
}

const DEFAULT_SNAP_THRESHOLD = 10;

const CLOSE_THRESHOLD = 12;

export class DrawFeatureHandler implements Handler<DrawFeatureOptions> {
  readonly name = 'drawFeature';
  private readonly _map: EditHandlerHost;
  private _enabled = false;
  private _configuredOptions: DrawFeatureOptions;

  private _releaseEditScope?: () => void;
  private _unbindKeys?: () => void;
  private _vertices: [number, number][] = [];
  private _cursorCoord: [number, number] | null = null;
  private _snapCoord: [number, number] | null = null;
  private _snapKind: DrawOverlaySnapKind = null;

  private _onMapMoveBound = () => this._onMapMove();
  private _onKeyDownBound = (e: KeyboardEvent) => this._onKeyDown(e);

  private readonly _onEditModeChange = (event: { mode: string }): void => {
    if (this._enabled && (this._map.getEditMode?.() ?? event.mode) !== 'draw') {
      this._quietDisable();
    }
  };

  constructor(map: EditHandlerHost, opts?: Partial<DrawFeatureOptions>) {
    this._map = map;
    this._configuredOptions = { ...(opts ?? {}) } as DrawFeatureOptions;
  }

  private get _opts(): DrawFeatureOptions {
    return controlledDrawings.get(this)?.options ?? this._configuredOptions;
  }

  isEnabled(): boolean {
    return this._enabled;
  }

  setOptions(o: Partial<DrawFeatureOptions>): void {
    this._configuredOptions = { ...this._configuredOptions, ...o };
  }

  getCursor(): string | null {
    return this._enabled ? 'crosshair' : null;
  }

  getOptions(): Readonly<DrawFeatureOptions> {
    return { ...this._opts };
  }

  enable(): void {
    if (this._enabled) return;
    if (!this._opts.source || !this._opts.type) {
      throw new Error('drawFeature: source+type required; call setOptions({source,type}) first');
    }
    this._enabled = true;
    this._map.on('editmodechange', this._onEditModeChange);
    this._unbindKeys = bindEditorKeydown(this._map, this._onKeyDownBound);
    this._map.on('move', this._onMapMoveBound);
    this._map.setEditMode('draw');
    getHandlerManager(this)?.refreshCursor();
  }

  disable(): void {
    this._disable(true);
  }

  private _quietDisable(): void {
    this._disable(false);
  }

  private _disable(clearMode: boolean): void {
    if (!this._enabled) return;
    this._enabled = false;
    controlledDrawings.get(this)?.finish();
    this._map.off('editmodechange', this._onEditModeChange);
    this._clearDrawState();
    this._unbindKeys?.();
    this._unbindKeys = undefined;
    this._map.off('move', this._onMapMoveBound);
    this._map.clearEditDrawState();
    if (clearMode) this._map.setEditMode('none');
    getHandlerManager(this)?.refreshCursor();
    this._map.render();
  }

  handlePointer(ev: NormalizedPointerEvent): HandlerResult {
    if (!this._enabled) return 'passthrough';
    const px = ev.point.x,
      py = ev.point.y;
    if (ev.kind === 'move') {
      this._onMouseMove(px, py);
      return 'passthrough';
    }
    if (ev.kind === 'click') {
      if (ev.button !== 0) return 'passthrough';
      this._onClick(px, py);
      return 'consumed';
    }
    if (ev.kind === 'dblclick') {
      this._onDblClick(ev.originalEvent as MouseEvent);
      return 'consumed';
    }
    return 'passthrough';
  }

  private _onMapMove(): void {
    if (this._vertices.length > 0) {
      this._updateDrawState();
    }
  }

  private _onMouseMove(px: number, py: number): void {
    const dataCoord = this._map.unproject(px, py);
    this._cursorCoord = [dataCoord[0], dataCoord[1]];

    const hadSnap = this._snapCoord !== null;
    const snap = this._findSnapTarget(px, py);
    this._snapCoord = snap?.coord ?? null;
    this._snapKind = snap?.kind ?? null;

    if (this._vertices.length > 0 || this._snapCoord || hadSnap) {
      this._updateDrawState();
    }
  }

  private _onClick(px: number, py: number): void {
    const scope = this._map._editScope?.();
    if (scope?.isOpen === false) return;
    this._releaseEditScope ??= scope?.onClose(() => {
      this._clearDrawState();
      this._map.clearEditDrawState();
      this._map.render();
    });
    const coord: [number, number] = this._snapCoord
      ? [this._snapCoord[0], this._snapCoord[1]]
      : this._map.unproject(px, py);

    if (this._opts.type === 'point') {
      this._vertices = [coord];
      this._commitFeature();
      return;
    }

    if (this._opts.type === 'polygon' && this._vertices.length >= 3) {
      const firstVtx = this._vertices[0];
      const firstPx = this._map.project(firstVtx[0], firstVtx[1]);
      const dist = Math.hypot(firstPx[0] - px, firstPx[1] - py);
      if (dist <= CLOSE_THRESHOLD) {
        this._commitFeature();
        return;
      }
    }

    this._vertices.push(coord);
    this._updateDrawState();
  }

  private _onDblClick(e: MouseEvent): void {
    e.preventDefault();
    e.stopPropagation();

    if (this._opts.type === 'point') return;

    if (this._opts.type === 'polyline' && this._vertices.length >= 2) {
      this._commitFeature();
    } else if (this._opts.type === 'polygon' && this._vertices.length >= 3) {
      this._commitFeature();
    }
  }

  private _onKeyDown(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      this._clearDrawState();
      this._map.clearEditDrawState();
      this._map.render();
    }
  }

  private _findSnapTarget(
    px: number,
    py: number,
  ): { coord: [number, number]; kind: DrawOverlaySnapKind } | null {
    const map = this._map;
    const options = this._opts;
    const sources = options.snapSources ?? [options.source];
    const snapToVertex = options.snapToVertex !== false;
    const snapToEdge = options.snapToEdge !== false;

    const T = options.snapThreshold ?? DEFAULT_SNAP_THRESHOLD;
    let bestDist = T;
    let bestCoord: [number, number] | null = null;
    let bestKind: DrawOverlaySnapKind = null;

    const c0 = map.unproject(px - T, py - T);
    const c1 = map.unproject(px + T, py + T);
    const wMinX = Math.min(c0[0], c1[0]);
    const wMaxX = Math.max(c0[0], c1[0]);
    const wMinY = Math.min(c0[1], c1[1]);
    const wMaxY = Math.max(c0[1], c1[1]);

    for (const sourceId of sources) {
      const src = map.getSource(sourceId);
      if (!src) continue;
      const arcs = src.getArcs() as ArcCollection | undefined;
      if (!arcs?.getVertexData) continue;
      const vd = arcs.getVertexData();
      if (!vd) continue;
      const xx = vd.xx;
      const yy = vd.yy;
      const arcIds: number[] = [];
      const bounds = vd.bb;
      for (let arcId = 0; arcId < vd.nn.length; arcId++) {
        const offset = arcId * 4;
        if (
          bounds &&
          (bounds[offset + 2] < wMinX ||
            bounds[offset] > wMaxX ||
            bounds[offset + 3] < wMinY ||
            bounds[offset + 1] > wMaxY)
        )
          continue;
        arcIds.push(arcId);
      }

      if (snapToVertex) {
        for (const arcId of arcIds) {
          const end = vd.ii[arcId] + vd.nn[arcId];
          for (let i = vd.ii[arcId]; i < end; i++) {
            const x = xx[i];
            const y = yy[i];
            if (x < wMinX || x > wMaxX || y < wMinY || y > wMaxY) continue;
            const projected = map.project(x, y);
            const dist = Math.hypot(projected[0] - px, projected[1] - py);
            if (dist < bestDist) {
              bestDist = dist;
              bestCoord = [x, y];
              bestKind = 'vertex';
            }
          }
        }
      }

      if (snapToEdge) {
        const visitSegment = (i: number, j: number, arcXx: Float64Array, arcYy: Float64Array) => {
          const ax = arcXx[i],
            ay = arcYy[i];
          const bx = arcXx[j],
            by = arcYy[j];
          const sMinX = ax < bx ? ax : bx;
          const sMaxX = ax < bx ? bx : ax;
          const sMinY = ay < by ? ay : by;
          const sMaxY = ay < by ? by : ay;
          if (sMaxX < wMinX || sMinX > wMaxX || sMaxY < wMinY || sMinY > wMaxY) return;
          const a = map.project(ax, ay);
          const b = map.project(bx, by);
          const r = projectPointOnSegment([px, py], a, b);
          if (r.dist < bestDist) {
            bestDist = r.dist;
            bestCoord = map.unproject(r.point[0], r.point[1]);
            bestKind = 'edge';
          }
        };
        if (arcs.forEachArcSegment) {
          for (const arcId of arcIds) arcs.forEachArcSegment(arcId, visitSegment);
        } else {
          arcs.forEachSegment?.(visitSegment);
        }
      }
    }

    if (snapToVertex) {
      for (const v of this._vertices) {
        const projected = map.project(v[0], v[1]);
        const dist = Math.hypot(projected[0] - px, projected[1] - py);
        if (dist < bestDist) {
          bestDist = dist;
          bestCoord = [v[0], v[1]];
          bestKind = 'vertex';
        }
      }
    }

    if (!bestCoord) return null;
    return { coord: bestCoord, kind: bestKind };
  }

  private _commitFeature(): void {
    if (this._vertices.length === 0 || this._map._editScope?.().isOpen === false) return;

    const options = this._opts;
    const source = this._map.getSource(options.source);
    if (!source) return;

    const resume = suspendSourcePreviews([source]);
    try {
      if (this._opts !== options || this._map.getSource(options.source) !== source) return;
      if (!this._vertices.length) return;
      this._appendFeature(source, options);
    } finally {
      resume();
    }
  }

  private _appendFeature(source: MutableTopologySource, options: DrawFeatureOptions): void {
    const { source: sourceId, type } = options;
    const dataset = source.getDataset();
    if (!dataset) return;

    const layer = this._resolveTargetLayer(dataset.layers, options);
    if (!layer) {
      this._clearDrawState();
      this._map.clearEditDrawState();
      return;
    }
    const layerIndex = dataset.layers.indexOf(layer);

    let appendedShape: FeatureShape;
    let arcVertices: [number, number][] | undefined;
    let arcs: ArcCollection | undefined;

    if (type === 'point') {
      appendedShape = [this._vertices[0]];
    } else {
      arcVertices =
        type === 'polygon' ? [...this._vertices, this._vertices[0]] : [...this._vertices];

      arcs = dataset.arcs;
      if (!arcs) {
        return;
      }

      if (type === 'polygon') {
        const adapter = getDefaultMapshaperAdapter();
        try {
          if (!arcVertices.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)))
            throw new SplitGeometryValidationError(
              'geometry',
              'polygon coordinates must be finite',
            );
          const importer = adapter.createPathImporter({ type: 'polygon' });
          importer.startShape();
          importer.importRing(arcVertices, false);
          const normalized = importer.done();
          const shape = normalized.layers[0]?.shapes?.[0] as PathShape | null;
          if (!normalized.arcs || !shape)
            throw new SplitGeometryValidationError(
              'geometry',
              'polygon must enclose a non-zero area',
            );
          validatePolygon(shape, normalized.arcs, adapter);
          arcVertices = adapter.exportPathData(shape, normalized.arcs, 'polygon').pathData[0]!
            .points;
        } catch (error) {
          if (!(error instanceof SplitGeometryValidationError)) throw error;
          this._clearDrawState();
          this._map.clearEditDrawState();
          const result = Err.validation('geometry', error.reason);
          if (!result.ok) this._map.fire('error', { error: result.error });
          this._map.render();
          return;
        }
      }

      const newArcId = this._appendArc(arcs, arcVertices);
      appendedShape = [[newArcId]];
    }

    (layer.shapes ??= []).push(appendedShape);

    let appendedRecord: Record<string, unknown> | null = null;
    if (layer.data) {
      const records = layer.data.getRecords?.();
      if (records) {
        appendedRecord = createLayerRecord(layer);
        records.push(appendedRecord);
      }
    }

    markShapeCountChanged(source);
    source.refreshDisplayArcs();

    this._map.pushCommand(
      new FeatureCreateCommand({
        geometryType: type,
        layer,
        source,
        appendedShape,
        appendedRecord,
        arcVertices,
        arcs,
      }),
    );

    const featureId = layer.shapes.length - 1;
    const layerId = getLayerId(layer, layerIndex >= 0 ? layerIndex : 0);

    this._map.fire('feature_created', {
      id: featureId,
      source: sourceId,
      layer: layerId,
      geometryType: type,
      properties: { ...appendedRecord },
    });

    this._clearDrawState();
    this._map.clearEditDrawState();
    source.fire('data', { reason: 'edit' });
  }

  private _resolveTargetLayer(
    layers: MapshaperLayer[],
    { sourceLayer, type }: DrawFeatureOptions,
  ): MapshaperLayer | null {
    if (sourceLayer !== undefined) {
      const layer = resolveLayerInList(layers, sourceLayer);
      return layer?.geometry_type === type ? layer : null;
    }

    for (const layer of layers) {
      if (layer.geometry_type === type) return layer;
    }

    return null;
  }

  private _appendArc(arcs: ArcCollection, vertices: [number, number][]): number {
    return getDefaultMapshaperAdapter().appendArc(arcs, vertices);
  }

  private _updateDrawState(): void {
    this._map.setEditDrawState({
      vertices: [...this._vertices],
      cursorCoord: this._snapCoord || this._cursorCoord,
      snapCoord: this._snapCoord,
      snapKind: this._snapKind,
      geometryType: this._opts.type,
      drawColor: this._opts.drawColor || EMAP_THEME_COLORS.primary,
    });
  }

  private _clearDrawState(): void {
    this._releaseEditScope?.();
    this._releaseEditScope = undefined;
    this._vertices = [];
    this._cursorCoord = null;
    this._snapCoord = null;
    this._snapKind = null;
  }
}

export { projectPointOnSegment };
