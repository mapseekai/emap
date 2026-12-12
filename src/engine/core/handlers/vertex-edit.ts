import type { Handler, HandlerResult, NormalizedPointerEvent } from '../handler';
import { getHandlerManager } from '../handler-manager';
import type { EmapEventMap } from '../event-map';
import type { EditVertexShape, EditVertexArcs } from '../../map/types';
import { Selection } from '../../map/selection';
import { SplitSharedArcsCommand } from '../../map/edit-commands/split-shared-arcs';
import { VertexMoveCommand } from '../../map/edit-commands/vertex-move';
import { VertexInsertCommand } from '../../map/edit-commands/vertex-insert';
import {
  planTopologyNodeDeletion,
  type TopologyNodeDeletion,
} from '../../../domain/edit/commands/topology-node-deletion';
import { AtomicCompositeCommand, CompositeCommand } from '../../../domain/edit/commands/composite';
import { WithSelectionCommand } from '../../../domain/edit/commands/_shared';
import type { EditCommand } from '../../../domain/edit/edit-command';
import { canPreviewSources, suspendSourcePreviews } from '../../../domain/edit/edit-previews';
import {
  absArcId,
  bumpEditVersion,
  isPathLayer,
  type ArcCollection,
  type PathLayer,
} from '../../../shared/types/mapshaper-types';
import type { TopologySource } from '../../../domain/source/source';
import {
  createTableFromRows,
  getDefaultMapshaperAdapter,
} from '../../../integrations/mapshaper/adapter';
import { getLayerId } from '../../../domain/source/layer-utils';
import { LayerRegistry } from '../../map/layer-registry';
import { isSharedNode } from '../../../domain/edit/commands/split-shared-node';
import type { EditHandlerHost } from './edit-handler-host';
import { bindModalEdit } from './modal-edit';
import { EMAP_THEME_COLORS } from '../../../shared/theme-colors';
import { VertexDragRegion } from '../../rendering/vertex-drag-region';
import { bumpVertexMoveVersion, recordVertexMove } from '../../rendering/layer-presentation';

type EditableArcs = ArcCollection & Required<Pick<ArcCollection, 'getVertex2' | 'getVertexData'>>;

function isEditableArcs(arcs: ArcCollection | undefined): arcs is EditableArcs {
  return typeof arcs?.getVertex2 === 'function' && typeof arcs.getVertexData === 'function';
}

interface HoveredFeature {
  source: string;
  layer: string;
  id: number;
  shape: EditVertexShape;
  arcs: EditableArcs;
  geometryType: string;
  allLayers: PathLayer[];
}

interface SelectedNode {
  source: string;
  layer: string;
  vertexIds: number[];
  coords: [number, number];
}

interface DetachedNodeSelection {
  source: string;
  layer: string;
  id: number;
  coords: [number, number];
  vertexIds: number[];
}

interface DragPreview {
  sourceId: string;
  editVersion: number | undefined;
  origins: Map<number, { ids: number[]; coords: [number, number] }>;
}

interface BatchDrag {
  readonly from: readonly [number, number];
  readonly press: readonly [number, number];
  readonly previewOffset: [number, number];
}

const VERTEX_HIT_THRESHOLD = 10;
const EMPTY_EDIT_ARCS: EditVertexArcs = {
  getArcIter: () => ({ x: 0, y: 0, hasNext: () => false }),
};

const DEFAULT_POLYGON_FILL = EMAP_THEME_COLORS.selection;
function validateHoverVertexRadius(radius: number | null | undefined): void {
  if (radius != null && (!Number.isFinite(radius) || radius <= 0)) {
    throw new RangeError('hoverVertexRadius must be a finite positive CSS-pixel radius');
  }
}

export interface VertexEditOptions {
  /** Radius of a hovered existing vertex in CSS pixels. Default 8. Pass null to reset. */
  hoverVertexRadius?: number | null;
  /** CSS color of a hovered existing vertex. Defaults to the theme primary. Pass null to reset. */
  hoverVertexColor?: string | null;
  /** Restrict editable hit-testing to these layer ids/names. Default = all visible. */
  layers?: string[];
  /** Polygon hover fill. Default `EMAP_THEME_COLORS.selection`. */
  polygonFillColor?: string;
  /** Pixel threshold for snapping a dragged vertex to another feature. Default 10. */
  snapThreshold?: number;
  /** Snap dragged vertices to other features' existing vertices. Default true. */
  snapToVertex?: boolean;
  /** Snap dragged vertices to other features' edges. Default true. */
  snapToEdge?: boolean;
}

export class VertexEditHandler implements Handler<VertexEditOptions> {
  readonly name = 'vertexEdit';
  private readonly _map: EditHandlerHost;
  private _enabled = false;
  private _polygonFillColor: string | null;
  private _hoverVertexRadius: number | null;
  private _hoverVertexColor: string | null;
  private _layers: string[] | undefined;

  private _hoveredFeature: HoveredFeature | null = null;
  private _hoverVertexCoords: [number, number] | null = null;
  private _hoverVertexIds: number[] = [];
  private _hoverType: 'vertex' | 'interpolated' | null = null;
  private _hoverInsertionId: number = -1;
  private _detachedNode: DetachedNodeSelection | null = null;
  private _dragging: boolean = false;
  private _neighborShapes: EditVertexShape[] = [];
  private _shapeSignatureIds = new WeakMap<object, number>();
  private _nextShapeSignatureId = 1;
  private _dragFromCoords: [number, number] | null = null;
  private _releaseEditScope?: () => void;
  private _dragRegion?: VertexDragRegion;
  private readonly _dragPreview = new Map<ArcCollection, DragPreview>();
  private _snapThreshold: number;
  private _snapToVertex: boolean;
  private _snapToEdge: boolean;
  private _historyCanRedo = false;
  private _selectedNodes: SelectedNode[] = [];
  private _bandStart: { x: number; y: number } | null = null;
  private _bandEnd: { x: number; y: number } | null = null;
  private _bandAdditive = false;
  private _batchDrag: BatchDrag | null = null;
  private _onKeyDownBound = (event: KeyboardEvent) => this._onKeyDown(event);

  private _onMapMoveBound = () => this._onMapMove();
  private _unbindMode?: () => void;
  private _onHistoryChangeBound = ({ action, canRedo }: EmapEventMap['historychange']) => {
    const redoStateChanged = canRedo !== this._historyCanRedo;
    this._historyCanRedo = canRedo ?? this._map.canRedo?.() ?? false;
    if (!action && !redoStateChanged) return;
    this._dismissContextMenu();
    this._detachedNode = null;
    const hadSelectedNodes = this._selectedNodes.length > 0;
    this._clearSelectedNodes();
    if (!this._clearHoverState() && hadSelectedNodes) this._map.clearEditVertexState();
  };
  private _onSelectionChangeBound = () => this._onSelectionChange();
  private _closeVertexMenu?: () => void;

  constructor(map: EditHandlerHost, opts: VertexEditOptions = {}) {
    validateHoverVertexRadius(opts.hoverVertexRadius);
    this._map = map;
    this._hoverVertexRadius = opts.hoverVertexRadius ?? null;
    this._hoverVertexColor = opts.hoverVertexColor ?? null;
    this._layers = opts.layers;
    this._polygonFillColor =
      opts.polygonFillColor !== undefined ? opts.polygonFillColor : DEFAULT_POLYGON_FILL;
    this._snapThreshold = opts.snapThreshold ?? VERTEX_HIT_THRESHOLD;
    this._snapToVertex = opts.snapToVertex !== false;
    this._snapToEdge = opts.snapToEdge !== false;
  }

  isEnabled(): boolean {
    return this._enabled;
  }

  enable(): void {
    if (this._enabled) return;
    this._enabled = true;
    this._historyCanRedo = this._map.canRedo?.() ?? false;
    this._unbindMode = bindModalEdit(
      this._map,
      'vertex',
      () => this._disable(false),
      this._onKeyDownBound,
    );
    this._map.on('move', this._onMapMoveBound);
    this._map.on('historychange', this._onHistoryChangeBound);
    this._map.on('selectionchange', this._onSelectionChangeBound);
    this._map.setEditMode('vertex');
    getHandlerManager(this)?.refreshCursor();
  }

  getCursor(): string | null {
    return this._enabled ? 'crosshair' : null;
  }

  disable(): void {
    this._disable(true);
  }

  private _disable(clearMode: boolean): void {
    if (!this._enabled) return;
    this._dismissContextMenu();
    this._enabled = false;
    this._hoveredFeature = null;
    this._hoverVertexCoords = null;
    this._hoverVertexIds = [];
    this._hoverType = null;
    this._hoverInsertionId = -1;
    this._detachedNode = null;
    this._neighborShapes = [];
    this._clearSelectedNodes();
    this._bandStart = null;
    this._bandEnd = null;
    this._batchDrag = null;
    this._dragging = false;
    this._dragFromCoords = null;
    this._releaseDragScope();
    this._unbindMode?.();
    this._unbindMode = undefined;
    this._map.off('move', this._onMapMoveBound);
    this._map.off('historychange', this._onHistoryChangeBound);
    this._map.off('selectionchange', this._onSelectionChangeBound);
    this._map.clearEditVertexState();
    this._restoreDragPreview();
    if (clearMode && !this._enabled) this._map.setEditMode('none');
    getHandlerManager(this)?.refreshCursor();
    this._map.render();
  }

  setOptions(o: Partial<VertexEditOptions>): void {
    validateHoverVertexRadius(o.hoverVertexRadius);
    const hoverStyleChanged =
      (o.hoverVertexRadius !== undefined && o.hoverVertexRadius !== this._hoverVertexRadius) ||
      (o.hoverVertexColor !== undefined && o.hoverVertexColor !== this._hoverVertexColor);
    if (o.hoverVertexRadius !== undefined) this._hoverVertexRadius = o.hoverVertexRadius;
    if (o.hoverVertexColor !== undefined) this._hoverVertexColor = o.hoverVertexColor;
    if (o.layers !== undefined) this._layers = o.layers;
    if (o.polygonFillColor !== undefined) {
      this._polygonFillColor = o.polygonFillColor;
    }
    if (o.snapThreshold !== undefined) this._snapThreshold = o.snapThreshold;
    if (o.snapToVertex !== undefined) this._snapToVertex = o.snapToVertex;
    if (o.snapToEdge !== undefined) this._snapToEdge = o.snapToEdge;
    if (hoverStyleChanged && this._enabled && this._hoverType === 'vertex') {
      this._updateEditState();
      this._map.render();
    }
  }

  getOptions(): Readonly<VertexEditOptions> {
    return {
      hoverVertexRadius: this._hoverVertexRadius,
      hoverVertexColor: this._hoverVertexColor,
      layers: this._layers,
      polygonFillColor: this._polygonFillColor ?? undefined,
      snapThreshold: this._snapThreshold,
      snapToVertex: this._snapToVertex,
      snapToEdge: this._snapToEdge,
    };
  }

  handlePointer(ev: NormalizedPointerEvent): HandlerResult {
    if (!this._enabled) return 'passthrough';
    const px = ev.point.x,
      py = ev.point.y;
    if (ev.kind === 'move') {
      if (this._bandStart) {
        this._bandEnd = { x: px, y: py };
        this._updateEditState();
        this._map.render();
        return 'exclusive';
      }
      if (this._dragging) {
        this._handleDrag(px, py);
        return 'exclusive';
      }
      this._onMouseMove(px, py);
      return 'passthrough';
    }
    if (ev.kind === 'down') {
      if (ev.button !== 0) return 'passthrough';
      if (!this._hoveredFeature) {
        this._bandStart = { x: px, y: py };
        this._bandEnd = { x: px, y: py };
        this._bandAdditive = ev.modifiers.shift;
        this._updateEditState();
        this._map.render();
        return 'exclusive';
      }
      this._onMouseDown(px, py);
      return this._dragging ? 'exclusive' : 'passthrough';
    }
    if (ev.kind === 'up') {
      if (this._bandStart) {
        this._finishBand(px, py);
        return 'passthrough';
      }
      if (!this._dragging) return 'passthrough';
      this._finishDrag(px, py);
      return 'passthrough';
    }
    if (ev.kind === 'contextmenu') {
      this._onContextMenu(ev.originalEvent as MouseEvent);
      return 'consumed';
    }
    return 'passthrough';
  }

  private _onMapMove(): void {
    if ((this._hoveredFeature && !this._dragging) || this._bandStart) {
      this._updateEditState();
    }
  }

  private _onSelectionChange(): void {
    if (this._selectedNodes.length === 0) return;
    this._clearSelectedNodes();
    this._updateEditState();
  }

  private _onContextMenu(e: MouseEvent): void {
    e.preventDefault();
    const scope = this._map._editScope?.();
    if (this._dragging || scope?.isOpen === false) return;
    if (this._hoverType !== 'vertex' || this._hoverVertexIds.length === 0) return;
    if (!this._hoveredFeature) return;

    const hoveredFeature = this._hoveredFeature;
    const vertexCoords: [number, number] | null = this._hoverVertexCoords
      ? [this._hoverVertexCoords[0], this._hoverVertexCoords[1]]
      : null;
    const vertexIds = this._hoverVertexIds.slice();
    const source = this._map.getSource?.(hoveredFeature.source);
    const layers = this._map.layers;
    const layer =
      layers && LayerRegistry.resolveMutable(layers, hoveredFeature.source, hoveredFeature.layer);
    const vertexId = source && layer ? this._findHoveredFeatureVertexId() : null;
    const isShared =
      !this._matchesDetachedNode(hoveredFeature) &&
      !!source &&
      !!layer &&
      vertexId !== null &&
      isSharedNode(
        source as TopologySource,
        layer,
        hoveredFeature.id,
        vertexId,
        source.getLayers(),
      );
    this._dismissContextMenu();
    const dataset = source?.getDataset?.();
    const editVersion = dataset?.editVersion;
    let open = true;
    let dispose: (() => void) | undefined;
    this._closeVertexMenu = () => {
      open = false;
      dispose?.();
    };
    const run = (action: () => void) => () => {
      if (!open || scope?.isOpen === false) return;
      this._dismissContextMenu();
      const current = this._map.getSource?.(hoveredFeature.source);
      const currentDataset = current?.getDataset?.();
      if (
        current !== source ||
        currentDataset !== dataset ||
        currentDataset?.editVersion !== editVersion
      )
        return;
      action();
    };
    const request = {
      clientX: e.clientX,
      clientY: e.clientY,
      deleteNode: run(() => this._deleteHoveredVertex(hoveredFeature, vertexIds)),
      splitNode:
        isShared && vertexId !== null && vertexCoords
          ? run(() => this._splitHoveredNode(hoveredFeature, vertexId, vertexCoords))
          : undefined,
    };
    if (this._map._presentVertexContextMenu) {
      dispose = this._map._presentVertexContextMenu(request);
      if (!open) dispose();
    } else {
      this._map.fire('vertex_contextmenu', request);
    }
  }

  private _findHoveredFeatureVertexId(): number | null {
    const feature = this._hoveredFeature;
    if (!feature || this._hoverVertexIds.length === 0) return null;

    const featureArcIds = new Set<number>();
    for (const part of feature.shape) {
      for (const rawArcId of part) {
        featureArcIds.add(absArcId(rawArcId));
      }
    }

    const data = feature.arcs.getVertexData();
    const adapter = getDefaultMapshaperAdapter();
    for (const vertexId of this._hoverVertexIds) {
      if (vertexId < 0 || vertexId >= data.xx.length) continue;
      const arcId = adapter.findArcIdFromVertexId(vertexId, data.ii);
      if (featureArcIds.has(arcId)) return vertexId;
    }
    return null;
  }

  private _splitHoveredNode(
    hoveredFeature: HoveredFeature,
    vertexId: number,
    capturedCoords: [number, number] | null = this._hoverVertexCoords,
  ): void {
    const detachedVertexIds = this._map.editSession.splitSharedNode(
      {
        source: hoveredFeature.source,
        layer: hoveredFeature.layer,
        id: hoveredFeature.id,
      },
      vertexId,
    );
    if (!detachedVertexIds || detachedVertexIds.length === 0) return;
    const layer = LayerRegistry.resolveMutable(
      this._map.layers,
      hoveredFeature.source,
      hoveredFeature.layer,
    );
    const shape = layer?.shapes?.[hoveredFeature.id];
    if (!shape || !capturedCoords) return;

    hoveredFeature.shape = shape as EditVertexShape;
    this._hoveredFeature = hoveredFeature;
    this._hoverVertexCoords = [capturedCoords[0], capturedCoords[1]];
    this._hoverVertexIds = detachedVertexIds;
    this._detachedNode = {
      source: hoveredFeature.source,
      layer: hoveredFeature.layer,
      id: hoveredFeature.id,
      coords: [capturedCoords[0], capturedCoords[1]],
      vertexIds: detachedVertexIds.slice(),
    };
    this._hoverType = 'vertex';
    this._hoverInsertionId = -1;
    this._neighborShapes = [];
    this._updateEditState();
    this._map.render();
  }

  private _deleteHoveredVertex(
    hoveredFeature: HoveredFeature | null = this._hoveredFeature,
    vertexIds: readonly number[] = this._hoverVertexIds,
  ): void {
    if (!hoveredFeature || vertexIds.length === 0) return;
    if (this._map.getSource(hoveredFeature.source)?.getArcs() !== hoveredFeature.arcs) return;
    this._deleteVertices(
      new Map([[hoveredFeature.source, vertexIds]]),
      'Delete topology node',
      false,
    );
  }

  private _deleteVertices(
    vertexIdsBySource: ReadonlyMap<string, readonly number[]>,
    label: string,
    reportInvalid: boolean,
  ): void {
    if (this._dragging || this._map._editScope?.().isOpen === false) return;
    const sources = [];
    for (const sourceId of vertexIdsBySource.keys()) {
      const source = this._map.getSource(sourceId);
      if (!source) return;
      sources.push(source);
    }
    const resume = suspendSourcePreviews(sources);
    try {
      const plans = new Map<string, TopologyNodeDeletion>();
      for (const [sourceId, vertexIds] of vertexIdsBySource) {
        const source = this._map.getSource(sourceId);
        if (!source) return;
        const plan = planTopologyNodeDeletion(
          source,
          vertexIds,
          source.getLayers(),
          (options) => new SplitSharedArcsCommand(options),
          (rows) => createTableFromRows(getDefaultMapshaperAdapter(), rows),
        );
        if (!plan) {
          if (reportInvalid) {
            this._map.fire('error', {
              error: new Error('vertexEdit: selection contains non-deletable nodes'),
            });
          }
          return;
        }
        plans.set(sourceId, plan);
      }

      const children = Array.from(plans.values(), ({ command }) => command);
      const geometry =
        children.length === 1 && label === children[0]?.label
          ? children[0]!
          : new AtomicCompositeCommand(children, label);
      let command: EditCommand = geometry;
      if (Array.from(plans.values()).some((plan) => plan.deletedFeatureCount > 0)) {
        const map = this._map;
        const selection = map._selection ?? new Selection();
        if (!map._selection) selection.apply(map.getSelection(), 'replace');
        const afterSelection = selection.getAll().flatMap((ref) => {
          const plan = plans.get(ref.source);
          if (!plan?.deletedFeatureCount) return [ref];
          const layer = LayerRegistry.resolveMutable(this._map.layers, ref.source, ref.layer);
          const ids = layer && plan.deletedFeatures.get(layer);
          if (!ids) return [ref];
          let shift = 0;
          for (const id of ids) {
            if (id === ref.id) return [];
            if (id > ref.id) break;
            shift++;
          }
          return [{ ...ref, id: ref.id - shift }];
        });
        command = new WithSelectionCommand(geometry, label, {
          selection,
          beforeSelection: selection.snapshot(),
          afterSelection,
          publishSelection: (diff) => {
            if (map._selection) map._fireSelectionChange?.(diff);
            else map.select(selection.getAll(), { mode: 'replace' });
          },
        });
      }

      try {
        command.do();
      } catch (error) {
        this._map.fire('error', { error });
        return;
      }
      this._map.pushCommand(command);
      command.publish?.();
      this._dismissContextMenu();
      this._detachedNode = null;
      const hadSelectedNodes = this._selectedNodes.length > 0;
      this._clearSelectedNodes();
      if (!this._clearHoverState() && hadSelectedNodes) this._map.clearEditVertexState();
      this._map.render();
    } finally {
      resume();
    }
  }

  private _refreshSourceDisplayArcs(sourceId: string): void {
    this._map.getSource(sourceId)?.refreshDisplayArcs();
  }

  private _bumpSourceEditVersion(sourceId: string, movedArcs?: ArcCollection): void {
    const source = this._map.getSource(sourceId);
    const dataset = source?.getDataset?.();
    if (dataset && movedArcs && source?.getArcs() === movedArcs) {
      bumpVertexMoveVersion(dataset);
    } else {
      bumpEditVersion(dataset);
    }
  }

  private _dismissContextMenu(): void {
    const close = this._closeVertexMenu;
    this._closeVertexMenu = undefined;
    close?.();
  }

  private _onMouseMove(px: number, py: number): void {
    const previousHoverSignature = this._getHoverSignature();

    const detached = this._detachedNode;
    if (detached) {
      const detachedPoint = this._map.project(detached.coords[0], detached.coords[1]);
      const dx = detachedPoint[0] - px;
      const dy = detachedPoint[1] - py;
      if (dx * dx + dy * dy <= VERTEX_HIT_THRESHOLD * VERTEX_HIT_THRESHOLD) {
        const source = this._map.getSource(detached.source);
        const layer = LayerRegistry.resolveMutable(
          this._map.layers,
          detached.source,
          detached.layer,
        );
        const shape =
          layer && isPathLayer(layer) && layer.shapes?.[detached.id]
            ? (layer.shapes[detached.id] as EditVertexShape)
            : null;
        const arcs = source?.getArcs();
        if (source && layer && isPathLayer(layer) && shape && isEditableArcs(arcs)) {
          this._hoveredFeature = {
            source: detached.source,
            layer: detached.layer,
            id: detached.id,
            shape,
            arcs,
            geometryType: layer.geometry_type,
            allLayers: source.getLayers().filter(isPathLayer),
          };
          const detachedIds = this._getDetachedVertexIds(detached.coords, arcs);
          if (detachedIds) {
            this._hoverVertexCoords = [...detached.coords];
            this._hoverVertexIds = detachedIds;
            this._hoverType = 'vertex';
            this._hoverInsertionId = -1;
            this._neighborShapes = [];
            if (this._getHoverSignature() !== previousHoverSignature) {
              this._updateEditState();
            }
            return;
          }
        }
      }
    }

    const hits = this._map.queryFeatures(
      [px, py],
      this._layers ? { layers: this._layers } : undefined,
    );
    if (hits.length === 0) {
      this._clearHoverState();
      return;
    }

    const hit = hits[0];
    if (hit.geometryType === 'point') {
      this._clearHoverState();
      return;
    }

    const source = this._map.getSource(hit.source);
    if (!source) return;
    const layers = source.getLayers();
    const arcs = source.getArcs();
    if (!isEditableArcs(arcs)) return;

    const resolvedLayer = LayerRegistry.resolveMutable(this._map.layers, hit.source, hit.layer);
    const shape =
      resolvedLayer && isPathLayer(resolvedLayer) && resolvedLayer.shapes?.[hit.id]
        ? (resolvedLayer.shapes[hit.id] as EditVertexShape)
        : null;
    if (!shape) return;

    this._hoveredFeature = {
      source: hit.source,
      layer: hit.layer,
      id: hit.id,
      shape,
      arcs,
      geometryType: hit.geometryType,
      allLayers: layers.filter(isPathLayer),
    };

    this._findNearestVertices(shape, arcs, px, py);
    if (!this._hoverVertexCoords) {
      this._findInterpolatedPoint(shape, arcs, px, py);
    }
    this._findNeighborShapes(arcs);
    if (this._getHoverSignature() === previousHoverSignature) {
      return;
    }
    this._updateEditState();
  }

  /**
   * Use MapshaperAdapter.findNearestVertices to discover ALL vertex indices
   * that share the same topological node (identical coordinates across all arcs).
   */
  private _findNearestVertices(
    shape: EditVertexShape,
    arcs: EditableArcs,
    px: number,
    py: number,
  ): void {
    if (!this._shapeHasScreenVertexNear(shape, arcs, px, py)) {
      this._hoverVertexCoords = null;
      this._hoverVertexIds = [];
      this._hoverType = null;
      this._hoverInsertionId = -1;
      return;
    }

    const p = this._map.unproject(px, py);

    // findNearestVertices returns ALL vertex IDs at the same topological node
    let ids: number[] = getDefaultMapshaperAdapter().findNearestVertices(p, shape, arcs);
    if (!ids || ids.length === 0) {
      this._hoverVertexCoords = null;
      this._hoverVertexIds = [];
      this._hoverType = null;
      this._hoverInsertionId = -1;
      return;
    }

    const vtxCoords = arcs.getVertex2(ids[0]);
    if (!vtxCoords) {
      this._hoverVertexCoords = null;
      this._hoverVertexIds = [];
      this._hoverType = null;
      this._hoverInsertionId = -1;
      return;
    }

    const detachedIds = this._getDetachedVertexIds(vtxCoords, arcs);
    if (detachedIds) ids = detachedIds;

    const projected = this._map.project(vtxCoords[0], vtxCoords[1]);
    const dist = Math.sqrt(
      (projected[0] - px) * (projected[0] - px) + (projected[1] - py) * (projected[1] - py),
    );

    if (dist <= VERTEX_HIT_THRESHOLD) {
      this._hoverVertexCoords = [vtxCoords[0], vtxCoords[1]];
      this._hoverVertexIds = ids;
      this._hoverType = 'vertex';
      this._hoverInsertionId = -1;
    } else {
      this._hoverVertexCoords = null;
      this._hoverVertexIds = [];
      this._hoverType = null;
      this._hoverInsertionId = -1;
    }
  }

  private _shapeHasScreenVertexNear(
    shape: EditVertexShape,
    arcs: EditableArcs,
    px: number,
    py: number,
  ): boolean {
    const thresholdSq = VERTEX_HIT_THRESHOLD * VERTEX_HIT_THRESHOLD;
    const minData = this._map.unproject(px - VERTEX_HIT_THRESHOLD, py - VERTEX_HIT_THRESHOLD);
    const maxData = this._map.unproject(px + VERTEX_HIT_THRESHOLD, py + VERTEX_HIT_THRESHOLD);
    const dataXMin = Math.min(minData[0], maxData[0]);
    const dataYMin = Math.min(minData[1], maxData[1]);
    const dataXMax = Math.max(minData[0], maxData[0]);
    const dataYMax = Math.max(minData[1], maxData[1]);
    const partBbox: number[] = [];

    const vertexIsNear = (x: number, y: number): boolean => {
      const projected = this._map.project(x, y);
      const dx = projected[0] - px;
      const dy = projected[1] - py;
      return dx * dx + dy * dy <= thresholdSq;
    };

    for (const part of shape) {
      if (arcs.getSimpleShapeBbox !== undefined) {
        arcs.getSimpleShapeBbox(part, partBbox);
        if (
          dataXMax < partBbox[0] ||
          dataXMin > partBbox[2] ||
          dataYMax < partBbox[1] ||
          dataYMin > partBbox[3]
        ) {
          continue;
        }
      }

      const shapeIter = arcs.getShapeIter?.(part);
      if (shapeIter) {
        while (shapeIter.hasNext()) {
          if (vertexIsNear(shapeIter.x, shapeIter.y)) return true;
        }
        continue;
      }

      for (const rawArcId of part) {
        const iter = arcs.getArcIter(rawArcId);
        while (iter.hasNext()) {
          if (vertexIsNear(iter.x, iter.y)) return true;
        }
      }
    }

    return false;
  }

  private _findInterpolatedPoint(
    shape: EditVertexShape,
    arcs: EditableArcs,
    px: number,
    py: number,
  ): void {
    const p = this._map.unproject(px, py);
    let minDist = Infinity;
    let closest: { insertionId: number; point: [number, number] } | null = null;

    const adapter = getDefaultMapshaperAdapter();
    adapter.forEachSegmentInShape(shape, arcs, (i, j, xx, yy) => {
      const x1 = xx[i],
        y1 = yy[i];
      const x2 = xx[j],
        y2 = yy[j];
      const p2 = adapter.findClosestPointOnSeg(p[0], p[1], x1, y1, x2, y2, 0);
      const dx = p2[0] - p[0];
      const dy = p2[1] - p[1];
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist < minDist) {
        minDist = dist;
        closest = {
          insertionId: (i < j ? i : j) + 1,
          point: [p2[0], p2[1]],
        };
      }
    });

    if (!closest) return;

    // Extract after null guard to avoid TS closure narrowing issue
    const closestResult = closest as { insertionId: number; point: [number, number] };

    const projected = this._map.project(closestResult.point[0], closestResult.point[1]);
    const pixelDist = Math.sqrt(
      (projected[0] - px) * (projected[0] - px) + (projected[1] - py) * (projected[1] - py),
    );

    if (pixelDist <= VERTEX_HIT_THRESHOLD) {
      this._hoverVertexCoords = closestResult.point;
      this._hoverVertexIds = [];
      this._hoverType = 'interpolated';
      this._hoverInsertionId = closestResult.insertionId;
    }
  }

  private _findNeighborShapes(arcs: EditableArcs): void {
    this._neighborShapes = [];
    if (!this._hoveredFeature || this._hoveredFeature.geometryType !== 'polygon') return;

    const { ii } = arcs.getVertexData();
    const hoveredShape = this._hoveredFeature.shape;

    const arcIdSet = new Set<number>();

    if (this._hoverVertexIds.length > 0) {
      for (const vtxId of this._hoverVertexIds) {
        arcIdSet.add(getDefaultMapshaperAdapter().findArcIdFromVertexId(vtxId, ii));
      }
    } else if (this._hoverType === 'interpolated' && this._hoverInsertionId > 0) {
      arcIdSet.add(
        getDefaultMapshaperAdapter().findArcIdFromVertexId(this._hoverInsertionId - 1, ii),
      );
    }

    if (arcIdSet.size === 0) return;

    const neighborShapes: EditVertexShape[] = [];
    for (const lyr of this._hoveredFeature.allLayers) {
      if (!lyr.shapes) continue;
      for (let shapeIdx = 0; shapeIdx < lyr.shapes.length; shapeIdx++) {
        const shape = lyr.shapes[shapeIdx];
        if (!shape || shape === hoveredShape) continue;
        let found = false;
        for (const part of shape) {
          for (const rawArcId of part) {
            if (arcIdSet.has(absArcId(rawArcId))) {
              found = true;
              break;
            }
          }
          if (found) break;
        }
        if (found) neighborShapes.push(shape);
      }
    }
    this._neighborShapes = neighborShapes;
  }

  private _updateEditState(): void {
    const offset = this._batchDrag?.previewOffset;
    const displayPoint = (p: [number, number]): [number, number] =>
      offset ? [p[0] + offset[0], p[1] + offset[1]] : p;
    const selectedVertices = this._selectedNodes.map((node) => displayPoint(node.coords));
    const band =
      this._bandStart && this._bandEnd
        ? { x0: this._bandStart.x, y0: this._bandStart.y, x1: this._bandEnd.x, y1: this._bandEnd.y }
        : null;
    if (!this._hoveredFeature) {
      const selectedArcs =
        this._selectedNodes.length > 0
          ? this._map.getSource(this._selectedNodes[0].source)?.getArcs()
          : undefined;
      if (band || selectedArcs) {
        this._map.setEditVertexState({
          shapes: [],
          arcs: selectedArcs ?? EMPTY_EDIT_ARCS,
          hoverVertex: null,
          selectedVertices,
          band,
        });
      }
      return;
    }
    const geomType = this._hoveredFeature.geometryType;
    const allShapes =
      this._neighborShapes.length > 0
        ? [this._hoveredFeature.shape, ...this._neighborShapes]
        : [this._hoveredFeature.shape];
    this._map.setEditVertexState({
      shapes: allShapes,
      arcs: this._hoveredFeature.arcs,
      hoverVertex: this._hoverVertexCoords && displayPoint(this._hoverVertexCoords),
      hoverType: this._hoverType,
      hoverVertexRadius: this._hoverVertexRadius ?? undefined,
      hoverVertexColor: this._hoverVertexColor ?? undefined,
      geometryType: geomType,
      polygonFill: geomType === 'polygon' ? this._polygonFillColor : null,
      neighborShapes: this._neighborShapes.length > 0 ? this._neighborShapes : undefined,
      selectedVertices,
      band,
    });
  }

  private _clearHoverState(): boolean {
    const hadState =
      this._hoveredFeature !== null ||
      this._hoverVertexCoords !== null ||
      this._hoverVertexIds.length > 0 ||
      this._hoverType !== null ||
      this._hoverInsertionId !== -1 ||
      this._neighborShapes.length > 0;
    if (!hadState) return false;

    this._hoveredFeature = null;
    this._hoverVertexCoords = null;
    this._hoverVertexIds = [];
    this._hoverType = null;
    this._hoverInsertionId = -1;
    this._neighborShapes = [];
    if (this._selectedNodes.length > 0) this._updateEditState();
    else this._map.clearEditVertexState();
    return true;
  }

  private _getHoverSignature(): string {
    if (!this._hoveredFeature) return 'none';
    const vertex = this._hoverVertexCoords
      ? `${this._hoverVertexCoords[0]},${this._hoverVertexCoords[1]}`
      : '';
    const neighborIds = this._neighborShapes
      .map((shape) => this._getShapeSignatureId(shape))
      .join(',');
    return [
      this._hoveredFeature.source,
      this._hoveredFeature.layer,
      this._hoveredFeature.id,
      this._hoveredFeature.geometryType,
      this._getShapeSignatureId(this._hoveredFeature.shape),
      this._hoverType ?? '',
      this._hoverInsertionId,
      this._hoverVertexIds.join(','),
      vertex,
      neighborIds,
    ].join('|');
  }

  private _getShapeSignatureId(shape: EditVertexShape): number {
    let id = this._shapeSignatureIds.get(shape);
    if (id === undefined) {
      id = this._nextShapeSignatureId++;
      this._shapeSignatureIds.set(shape, id);
    }
    return id;
  }

  private _onMouseDown(px: number, py: number): void {
    if (this._dragging || !this._hoverVertexCoords || !this._hoveredFeature) return;
    const scope = this._map._editScope?.();
    if (scope?.isOpen === false) return;
    const hovered = this._hoveredFeature;
    const source = this._map.getSource(hovered.source);
    if (!source || source.getArcs() !== hovered.arcs) return;
    const batch = this._isSelectedNode(hovered.source, this._hoverVertexIds);
    const sources = batch
      ? this._selectedNodes.flatMap((node) => {
          const selected = this._map.getSource(node.source);
          return selected ? [selected] : [];
        })
      : [source];
    if (!canPreviewSources(sources)) return;
    this._releaseDragScope();
    this._releaseEditScope = scope?.onClose(() => {
      this._releaseDragScope();
      this._dragging = false;
      this._batchDrag = null;
      this._dragFromCoords = null;
      this._detachedNode = null;
      this._restoreDragPreview();
      this._clearHoverState();
      this._map.render();
    }, sources);

    if (batch) {
      const from: [number, number] = [...this._hoverVertexCoords];
      this._batchDrag = { from, press: [px, py], previewOffset: [0, 0] };
      this._dragging = true;
      return;
    }

    if (this._hoverType === 'interpolated' && this._hoverInsertionId >= 0) {
      const arcs = this._hoveredFeature.arcs;
      const point: [number, number] = [this._hoverVertexCoords[0], this._hoverVertexCoords[1]];
      getDefaultMapshaperAdapter().insertVertex(arcs, this._hoverInsertionId, point);
      this._hoverVertexIds = [this._hoverInsertionId];
      this._hoverType = 'vertex';
      this._bumpSourceEditVersion(this._hoveredFeature.source);
      this._pushVertexInsertCommand(this._hoverInsertionId, point);
      // A synchronous history listener can end this gesture while publishing the insert.
      if (!this._hoverVertexCoords || (scope && !scope.isOpen)) return;
    }

    this._dragFromCoords = [this._hoverVertexCoords[0], this._hoverVertexCoords[1]];
    this._dragging = true;
  }

  private _pushVertexInsertCommand(insertionId: number, point: [number, number]): void {
    if (!this._hoveredFeature) return;
    const source = this._map.getSource(this._hoveredFeature.source);
    if (!source) return;
    this._map.pushCommand(
      new VertexInsertCommand({
        insertionId,
        point,
        arcs: this._hoveredFeature.arcs,
        source: source as TopologySource,
      }),
    );
  }

  private _isSelectedNode(source: string, vertexIds: readonly number[]): boolean {
    return this._selectedNodes.some(
      (node) =>
        node.source === source &&
        node.vertexIds.length === vertexIds.length &&
        node.vertexIds.every((vertexId) => vertexIds.includes(vertexId)),
    );
  }

  private _clearSelectedNodes(): void {
    this._selectedNodes = [];
  }

  private _finishBand(px: number, py: number): void {
    const start = this._bandStart;
    if (!start) return;
    const additive = this._bandAdditive;
    this._bandStart = null;
    this._bandEnd = null;
    this._bandAdditive = false;
    if (Math.abs(px - start.x) < 3 && Math.abs(py - start.y) < 3) {
      this._clearSelectedNodes();
      this._map.clearEditVertexState();
      this._map.render();
      return;
    }

    const minX = Math.min(start.x, px);
    const maxX = Math.max(start.x, px);
    const minY = Math.min(start.y, py);
    const maxY = Math.max(start.y, py);
    const selected = additive ? this._selectedNodes.slice() : [];
    const seen = new Set(
      selected.map((node) => `${node.source}:${node.coords[0]},${node.coords[1]}`),
    );
    const hits = this._map.queryFeatures(
      [
        [minX, minY],
        [maxX, maxY],
      ],
      this._layers ? { layers: this._layers } : undefined,
    );
    const adapter = getDefaultMapshaperAdapter();
    for (const hit of hits) {
      if (hit.geometryType === 'point') continue;
      const source = this._map.getSource(hit.source);
      const layer = LayerRegistry.resolveMutable(this._map.layers, hit.source, hit.layer);
      const arcs = source?.getArcs();
      const shape =
        layer && isPathLayer(layer) && layer.shapes?.[hit.id]
          ? (layer.shapes[hit.id] as EditVertexShape)
          : null;
      if (!source || !isEditableArcs(arcs) || !shape) continue;
      for (const part of shape) {
        for (const rawArcId of part) {
          const iter = arcs.getArcIter(rawArcId);
          const candidates: Array<[number, number]> = [];
          while (iter.hasNext()) {
            const screen = this._map.project(iter.x, iter.y);
            if (screen[0] < minX || screen[0] > maxX || screen[1] < minY || screen[1] > maxY)
              continue;
            candidates.push([iter.x, iter.y]);
          }
          // Topology lookups reuse mapshaper's arc iterator; consume it first.
          for (const coords of candidates) {
            const key = `${hit.source}:${coords[0]},${coords[1]}`;
            if (seen.has(key)) continue;
            const vertexIds = adapter.findNearestVertices(coords, shape, arcs);
            if (vertexIds.length === 0) continue;
            seen.add(key);
            selected.push({
              source: hit.source,
              layer: hit.layer,
              vertexIds,
              coords,
            });
          }
        }
      }
    }
    this._selectedNodes = selected;
    this._updateEditState();
    this._map.render();
  }

  private _onKeyDown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing) return;
    const target = event.target;
    if (
      typeof HTMLElement !== 'undefined' &&
      target instanceof HTMLElement &&
      (target.isContentEditable || target.closest('input, textarea, select'))
    )
      return;
    if (event.key === 'Escape') {
      if (this._selectedNodes.length === 0) return;
      this._clearSelectedNodes();
      this._updateEditState();
      this._map.render();
      return;
    }
    if (event.key !== 'Delete' && event.key !== 'Backspace') return;
    if (this._map._editScope?.().isOpen === false) return;
    if (this._selectedNodes.length === 0) {
      this._deleteHoveredVertex();
      return;
    }
    const vertexIdsBySource = new Map<string, number[]>();
    for (const node of this._selectedNodes) {
      const ids = vertexIdsBySource.get(node.source);
      if (ids) ids.push(...node.vertexIds);
      else vertexIdsBySource.set(node.source, node.vertexIds.slice());
    }
    this._deleteVertices(vertexIdsBySource, `Delete ${this._selectedNodes.length} vertices`, true);
  }

  private _resolveBatchDragCoords(
    drag: BatchDrag,
    px: number,
    py: number,
  ): readonly [number, number] {
    return px === drag.press[0] && py === drag.press[1] ? drag.from : this._map.unproject(px, py);
  }

  private _handleBatchDrag(drag: BatchDrag, px: number, py: number): void {
    const pointer = this._resolveBatchDragCoords(drag, px, py);
    const dx = pointer[0] - drag.from[0];
    const dy = pointer[1] - drag.from[1];
    if (dx === 0 && dy === 0 && this._dragPreview.size === 0) return;
    for (const node of this._selectedNodes) {
      const arcs = this._map.getSource(node.source)?.getArcs();
      if (!arcs) continue;
      this._moveDragPreview(node.source, arcs, node.vertexIds, node.coords, [
        node.coords[0] + dx,
        node.coords[1] + dy,
      ]);
    }
    drag.previewOffset[0] = dx;
    drag.previewOffset[1] = dy;
    this._updateEditState();
    if (this._dragRegion && this._map._previewVertexDrag?.(this._dragRegion)) return;
    for (const sourceId of new Set(this._selectedNodes.map((node) => node.source)))
      this._map.fire('rendercacheclear', { sourceId });
    this._map.render();
  }

  private _finishBatchDrag(drag: BatchDrag, px: number, py: number): void {
    this._batchDrag = null;
    this._dragging = false;
    const pointer = this._resolveBatchDragCoords(drag, px, py);
    const dx = pointer[0] - drag.from[0];
    const dy = pointer[1] - drag.from[1];
    if (dx === 0 && dy === 0) {
      if (this._dragPreview.size > 0) {
        this._restoreDragPreview();
        this._updateEditState();
        this._map.render();
      }
      return;
    }
    const needsSnap =
      this._dragRegion?.hasQueuedMoves ||
      dx !== drag.previewOffset[0] ||
      dy !== drag.previewOffset[1];
    const commands = [];
    const sources = new Map<string, ArcCollection | undefined>();
    for (const node of this._selectedNodes) {
      const source = this._map.getSource(node.source);
      if (!source) continue;
      const arcs = source.getArcs();
      if (!arcs) continue;
      const to: [number, number] = [node.coords[0] + dx, node.coords[1] + dy];
      if (needsSnap) this._moveDragPreview(node.source, arcs, node.vertexIds, node.coords, to);
      commands.push(
        new VertexMoveCommand({
          vertexIds: node.vertexIds.slice(),
          from: [node.coords[0], node.coords[1]],
          to,
          arcs,
          source: source as TopologySource,
        }),
      );
      node.coords = [...to];
      sources.set(node.source, this._dragPreview.has(arcs) ? arcs : undefined);
    }
    const region = this._endDragRegion('committed');
    this._dragPreview.clear();
    if (this._hoverVertexCoords) this._hoverVertexCoords = [pointer[0], pointer[1]];
    if (commands.length > 0) {
      this._map.pushCommand(new CompositeCommand(commands, `Move ${commands.length} vertices`));
      for (const [source, arcs] of sources) {
        this._refreshSourceDisplayArcs(source);
        this._bumpSourceEditVersion(source, arcs);
      }
    }
    this._updateEditState();
    if (!region || !this._map._previewVertexDrag?.(region)) this._map.render();
  }

  private _handleDrag(px: number, py: number): void {
    if (this._batchDrag) {
      this._handleBatchDrag(this._batchDrag, px, py);
      return;
    }
    if (!this._hoveredFeature || this._hoverVertexIds.length === 0) return;

    const dataCoords = this._resolveDragCoords(px, py);
    this._moveDragPreview(
      this._hoveredFeature.source,
      this._hoveredFeature.arcs,
      this._hoverVertexIds,
      this._dragFromCoords,
      dataCoords,
    );

    this._hoverVertexCoords = [dataCoords[0], dataCoords[1]];
    if (this._detachedNode && this._matchesDetachedNode(this._hoveredFeature)) {
      this._detachedNode.coords = [dataCoords[0], dataCoords[1]];
    }

    this._updateEditState();
    if (this._dragRegion && this._map._previewVertexDrag?.(this._dragRegion)) return;
    this._map.fire('rendercacheclear', { sourceId: this._hoveredFeature.source });
    this._map.render();
  }

  private _moveDragPreview(
    sourceId: string,
    arcs: ArcCollection,
    ids: number[],
    origin: [number, number] | null,
    target: [number, number],
  ): void {
    const dataset = this._map.getSource(sourceId)?.getDataset?.();
    const region = this._map._previewVertexDrag
      ? (this._dragRegion ??= new VertexDragRegion())
      : undefined;
    const first = ids[0];
    if (origin && first !== undefined) {
      let preview = this._dragPreview.get(arcs);
      if (!preview) {
        preview = {
          sourceId,
          editVersion: dataset?.editVersion,
          origins: new Map(),
        };
        this._dragPreview.set(arcs, preview);
      }
      if (!preview.origins.has(first)) preview.origins.set(first, { ids, coords: origin });
    }
    const move = () => {
      const tracked = recordVertexMove(dataset, arcs, ids, target);
      region?.include(sourceId, arcs, ids, target, tracked);
      getDefaultMapshaperAdapter().snapVertices(ids, target, arcs);
    };
    if (region?.deferMoves && this._dragging && first !== undefined)
      region.queueMove(arcs, first, move);
    else move();
  }

  private _endDragRegion(phase: 'committed' | 'cancelled'): VertexDragRegion | undefined {
    const region = this._dragRegion;
    if (region) {
      region.phase = phase;
      region.discardQueuedMoves();
    }
    this._dragRegion = undefined;
    return region;
  }

  private _restoreDragPreview(): void {
    this._endDragRegion('cancelled');
    if (this._dragPreview.size === 0) return;
    const previews = [...this._dragPreview];
    this._dragPreview.clear();
    const adapter = getDefaultMapshaperAdapter();
    const restored: string[] = [];
    for (const [arcs, preview] of previews) {
      const { sourceId, editVersion, origins } = preview;
      const source = this._map.getSource(sourceId);
      if (source?.getArcs() !== arcs || source.getDataset()?.editVersion !== editVersion) continue;
      for (const { ids, coords } of origins.values()) {
        recordVertexMove(source.getDataset(), arcs, ids, coords);
        adapter.snapVertices(ids, coords, arcs);
      }
      source.refreshDisplayArcs();
      restored.push(sourceId);
    }
    for (const sourceId of restored) this._map.fire('rendercacheclear', { sourceId });
  }

  private _matchesDetachedNode(
    feature: HoveredFeature,
    coords: [number, number] | null = this._hoverVertexCoords,
  ): boolean {
    const detached = this._detachedNode;
    return !!(
      detached &&
      coords &&
      detached.source === feature.source &&
      detached.layer === feature.layer &&
      detached.id === feature.id &&
      detached.coords[0] === coords[0] &&
      detached.coords[1] === coords[1]
    );
  }

  private _getDetachedVertexIds(coords: [number, number], arcs: EditableArcs): number[] | null {
    const detached = this._detachedNode;
    if (
      !detached ||
      !this._hoveredFeature ||
      !this._matchesDetachedNode(this._hoveredFeature, coords)
    ) {
      return null;
    }
    const data = arcs.getVertexData();
    const valid = detached.vertexIds.every(
      (id) => id < data.xx.length && data.xx[id] === coords[0] && data.yy[id] === coords[1],
    );
    if (!valid) {
      this._detachedNode = null;
      return null;
    }
    return detached.vertexIds.slice();
  }

  private _resolveDragCoords(px: number, py: number): [number, number] {
    return this._findDragSnapTarget(px, py) ?? this._map.unproject(px, py);
  }

  private _findDragSnapTarget(px: number, py: number): [number, number] | null {
    if (!this._hoveredFeature || (!this._snapToVertex && !this._snapToEdge)) return null;

    const source = this._map.getSource?.(this._hoveredFeature.source);
    const layers = source?.getLayers?.();
    const arcs = source?.getArcs?.();
    if (!layers || !isEditableArcs(arcs)) return null;

    const adapter = getDefaultMapshaperAdapter();
    const dataPoint = this._map.unproject(px, py);
    const movingVertices = new Set(this._hoverVertexIds);
    let bestDist = this._snapThreshold;
    let bestCoord: [number, number] | null = null;
    const snapBox: [[number, number], [number, number]] = [
      [px - this._snapThreshold, py - this._snapThreshold],
      [px + this._snapThreshold, py + this._snapThreshold],
    ];
    const snapMinData = this._map.unproject(snapBox[0][0], snapBox[0][1]);
    const snapMaxData = this._map.unproject(snapBox[1][0], snapBox[1][1]);
    const dataXMin = Math.min(snapMinData[0], snapMaxData[0]);
    const dataYMin = Math.min(snapMinData[1], snapMaxData[1]);
    const dataXMax = Math.max(snapMinData[0], snapMaxData[0]);
    const dataYMax = Math.max(snapMinData[1], snapMaxData[1]);
    const partBbox: number[] = [];

    const considerVertex = (
      vertexId: number,
      xx: Float64Array,
      yy: Float64Array,
      projected: [number, number],
    ) => {
      if (!this._snapToVertex || movingVertices.has(vertexId)) return;
      const dist = Math.hypot(projected[0] - px, projected[1] - py);
      if (dist < bestDist) {
        bestDist = dist;
        bestCoord = [xx[vertexId], yy[vertexId]];
      }
    };

    const hits = this._map.queryFeatures(
      snapBox,
      this._layers ? { layers: this._layers } : undefined,
    );
    if (hits.length === 0) return null;

    const layerById = new globalThis.Map<
      string,
      { layer: (typeof layers)[number]; layerId: string }
    >();
    for (let layerIndex = 0; layerIndex < layers.length; layerIndex++) {
      const layer = layers[layerIndex];
      if (!isPathLayer(layer) || !layer.shapes) continue;
      const layerId = getLayerId(layer, layerIndex);
      layerById.set(layerId, { layer, layerId });
    }

    for (const hit of hits) {
      if (hit.source !== this._hoveredFeature.source) continue;
      if (hit.geometryType === 'point') continue;
      if (hit.layer === this._hoveredFeature.layer && hit.id === this._hoveredFeature.id) continue;
      const entry = layerById.get(hit.layer);
      const shape = entry?.layer.shapes?.[hit.id];
      if (!shape) continue;
      const pathShape = shape as number[][];

      const candidateShape =
        arcs.getSimpleShapeBbox !== undefined
          ? pathShape.filter((part) => {
              arcs.getSimpleShapeBbox!(part, partBbox);
              return !(
                dataXMax < partBbox[0] ||
                dataXMin > partBbox[2] ||
                dataYMax < partBbox[1] ||
                dataYMin > partBbox[3]
              );
            })
          : pathShape;
      if (candidateShape.length === 0) continue;

      adapter.forEachSegmentInShape(candidateShape, arcs, (i, j, xx, yy) => {
        const projectedA = this._map.project(xx[i], yy[i]);
        const projectedB = this._map.project(xx[j], yy[j]);
        if (
          Math.max(projectedA[0], projectedB[0]) < snapBox[0][0] ||
          Math.min(projectedA[0], projectedB[0]) > snapBox[1][0] ||
          Math.max(projectedA[1], projectedB[1]) < snapBox[0][1] ||
          Math.min(projectedA[1], projectedB[1]) > snapBox[1][1]
        ) {
          return;
        }

        considerVertex(i, xx, yy, projectedA);
        considerVertex(j, xx, yy, projectedB);

        if (!this._snapToEdge) return;
        const closest = adapter.findClosestPointOnSeg(
          dataPoint[0],
          dataPoint[1],
          xx[i],
          yy[i],
          xx[j],
          yy[j],
          0,
        );
        const projected = this._map.project(closest[0], closest[1]);
        const dist = Math.hypot(projected[0] - px, projected[1] - py);
        if (dist < bestDist) {
          bestDist = dist;
          bestCoord = [closest[0], closest[1]];
        }
      });
    }

    return bestCoord;
  }

  private _releaseDragScope(): void {
    this._releaseEditScope?.();
    this._releaseEditScope = undefined;
  }

  private _finishDrag(px: number, py: number): void {
    this._releaseDragScope();
    if (this._batchDrag) {
      this._finishBatchDrag(this._batchDrag, px, py);
      return;
    }
    if (!this._dragging || !this._hoveredFeature) return;
    this._dragging = false;
    this._dragPreview.clear();

    const dataCoords = this._resolveDragCoords(px, py);
    const feature = this._hoveredFeature;
    const sourceId = feature.source;
    const movedVertexIds = this._hoverVertexIds.slice();
    const finishingDetachedNode = this._matchesDetachedNode(this._hoveredFeature);
    if (movedVertexIds.length > 0) {
      this._moveDragPreview(sourceId, feature.arcs, movedVertexIds, null, dataCoords);
      this._hoverVertexCoords = [dataCoords[0], dataCoords[1]];
      if (finishingDetachedNode && this._detachedNode) {
        this._detachedNode.coords = [dataCoords[0], dataCoords[1]];
      }
    }
    const region = this._endDragRegion('committed');

    // mapshaper's snapVerticesToPoint already updates the moved arcs' bounds
    // during the drag (see paths/mapshaper-vertex-utils.mjs). Avoid a no-op
    // transformPoints() here: it walks every vertex and rebuilds every arc bbox,
    // which is a visible mouseup pause on large datasets.
    const arcs = feature.arcs;

    this._refreshSourceDisplayArcs(sourceId);
    const from = this._dragFromCoords;
    const dragMoved = from && (from[0] !== dataCoords[0] || from[1] !== dataCoords[1]);
    this._bumpSourceEditVersion(
      sourceId,
      dragMoved && movedVertexIds.length > 0 ? arcs : undefined,
    );

    const source = this._map.getSource(sourceId);
    if (dragMoved && movedVertexIds.length > 0 && source) {
      this._map.pushCommand(
        new VertexMoveCommand({
          vertexIds: movedVertexIds,
          from: [from[0], from[1]],
          to: [dataCoords[0], dataCoords[1]],
          arcs: arcs,
          source: source as TopologySource,
        }),
      );
    }
    this._dragFromCoords = null;

    const coincidentVertexIds = getDefaultMapshaperAdapter().findNearestVertices(
      dataCoords,
      feature.shape,
      arcs,
    );
    if (coincidentVertexIds.length > 0 && this._hoveredFeature === feature) {
      this._hoverVertexIds = coincidentVertexIds;
    }

    if (finishingDetachedNode && this._detachedNode && source && this._hoveredFeature === feature) {
      const layer = LayerRegistry.resolveMutable(this._map.layers, sourceId, feature.layer);
      const featureVertexId = this._findHoveredFeatureVertexId();
      if (
        layer &&
        featureVertexId !== null &&
        isSharedNode(
          source as TopologySource,
          layer,
          feature.id,
          featureVertexId,
          source.getLayers(),
        )
      ) {
        this._detachedNode = null;
      }
    }

    this._map.fire('vertex_moved', {
      id: feature.id,
      source: sourceId,
      layer: feature.layer,
      vertexIndex: coincidentVertexIds[0] ?? movedVertexIds[0] ?? null,
      vertexIds: coincidentVertexIds.length ? coincidentVertexIds : movedVertexIds,
      coords: dataCoords,
    });

    if (!region || !this._map._previewVertexDrag?.(region)) this._map.render();
  }
}
