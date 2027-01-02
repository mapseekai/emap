import type { XY } from '../../domain/data/dataset';
import { equalsCRS } from '../../domain/geo/crs/crs';
import { featureGeometry } from '../data/geojson';
import type { MovingGeometry } from '../rendering/scene/vertex-preview';
import { resolveSnap } from './snapping';
import { readSketch } from './advanced/sketch';
import type { FeatureRef, SourceLayerRef } from '../../domain/data/references';
import type {
  Change,
  CommitOutcome,
  MutationService,
  Transaction,
} from '../../domain/edit/changes';
import type { EditableVertex, EditingService, SnapOptions } from '../../domain/edit/session';
import type { SelectionService, Tool } from '../../domain/style/view';
import { EmapError } from '../../shared/emap-error';
import { disposeResources } from '../../shared/settle-disposals';
import { projectPositions } from '../data/project';
import { marker, Overlay, visitFeature } from '../view/overlay';
import type { MapSurface } from '../view/surface';
import { type CatalogCommit, conflict, snapshotRef } from '../workspace/catalog';
import { prepareVertexMove, requireEditable } from './mutation';
import type { DragSource } from './vertices';
import { incidence } from '../query/spatial/incidence';

interface Draft {
  readonly geometry: MovingGeometry;
  readonly endPreview: () => void;
  readonly detach: boolean;
  readonly original: EditableVertex;
  readonly neighbors: readonly XY[][];
  readonly allowed: Promise<void>;
  readonly signal: AbortSignal;
  approved: boolean;
  next: XY;
  readonly source?: DragSource;
  finishing?: boolean;
}

function sameLayer(a: SourceLayerRef, b: SourceLayerRef) {
  return a.sourceId === b.sourceId && a.dataLayerId === b.dataLayerId;
}

export function nearestVertex(
  surface: MapSurface,
  pixel: XY,
  tolerance = 7,
  scope?: SourceLayerRef,
) {
  let nearest: EditableVertex | undefined;
  let best = tolerance * tolerance;
  const { datasets, layers } = surface.catalog.state;
  for (const hit of surface.query(pixel, tolerance)) {
    if (hit.kind !== 'vector' || (scope && !sameLayer(scope, hit.feature))) continue;
    const { feature } = hit;
    const { dataset } = layers.exact(feature.sourceId, feature.dataLayerId);
    const slot = datasets.get(dataset.id);
    if (!slot) continue;
    const snapshot = snapshotRef(slot);
    visitFeature(
      surface,
      feature,
      (coordinate, arcId, offset) => {
        const [x, y] = surface.camera.view.project(...coordinate);
        const distance = (x - pixel[0]) ** 2 + (y - pixel[1]) ** 2;
        if (distance > best) return;
        best = distance;
        const vertex =
          arcId === undefined
            ? { feature, snapshot, geometryRevision: slot.geometryRevision, pointIndex: offset }
            : {
                datasetId: slot.datasetId,
                generation: slot.generation,
                topologyRevision: slot.topologyRevision,
                arcId,
                offset,
              };
        nearest = {
          feature,
          coordinate,
          vertex,
          snapshot,
          displayCrs: nearest?.displayCrs ?? structuredClone(surface.camera.crs),
        };
      },
      hit.vertex && 'pointIndex' in hit.vertex ? hit.vertex.pointIndex : undefined,
    );
  }
  return nearest;
}

export function createEditingSession(
  surface: MapSurface,
  mutation: MutationService,
  getSelection: SelectionService['getAll'],
) {
  const { caller, catalog, tools } = surface;
  let draft: Draft | undefined;
  let masked: { canvas: HTMLCanvasElement; original: string } | undefined;
  function reveal() {
    if (masked) masked.canvas.style.clipPath = masked.original;
    masked = undefined;
  }
  let publishing: Transaction | undefined;
  const advancedWrites = new Set<AbortController>();
  let scope: SourceLayerRef | undefined;
  let sketch: XY[] = [];
  let sketchDatasetId: string | undefined;
  let properties: Readonly<Record<string, unknown>> | undefined;
  let hover: XY | undefined;
  let snapped = false;
  let snapping: SnapOptions | undefined;
  let detached = false;
  const viewWindow = surface.options.container.ownerDocument.defaultView;
  let idle: number | undefined;
  let discard: (() => void) | undefined;
  let spareDataset: string | undefined;
  function releaseSpare() {
    if (idle !== undefined) viewWindow?.cancelIdleCallback(idle);
    idle = undefined;
    discard?.();
    discard = undefined;
    spareDataset = undefined;
  }
  function reserveSpare() {
    releaseSpare();
    if (tools.active() !== 'vertex' || !viewWindow?.requestIdleCallback || draft) return;
    idle = viewWindow.requestIdleCallback((deadline) => {
      idle = undefined;
      if (draft || tools.active() !== 'vertex') return;
      if (deadline.timeRemaining() < 3) return reserveSpare();
      for (const spec of surface.layers.readable()) {
        if (scope && scope.sourceId !== spec.source) continue;
        const dataset = catalog.state.layers.list(spec.source)[0]?.dataset;
        const arcs = dataset?.arcs;
        if (!arcs) continue;
        discard = catalog.memory.warm([arcs.xx, arcs.yy, arcs.bb]);
        if (discard) spareDataset = dataset.id;
        return;
      }
    });
  }
  function snap(pixel: XY, dragging = false) {
    return snapping
      ? resolveSnap(surface, pixel, snapping, draft?.approved ? draft : undefined, dragging)
      : undefined;
  }

  const report = (error: unknown) => surface.fire('error', { error });
  const overlay = new Overlay(
    surface,
    paint,
    () => !!draft?.approved || !!sketch.length || !!hover,
  );
  function paint(ctx: CanvasRenderingContext2D) {
    const view = surface.camera.view;
    ctx.strokeStyle = '#ea580c';
    ctx.fillStyle = '#fff';
    ctx.lineWidth = 2;
    if (draft?.approved) {
      const point = view.project(...draft.next);
      const origin = view.project(...draft.original.coordinate);
      let left = Math.min(point[0], origin[0]),
        right = Math.max(point[0], origin[0]),
        top = Math.min(point[1], origin[1]),
        bottom = Math.max(point[1], origin[1]);
      const lines = draft.neighbors.map((neighbors) =>
        neighbors.map((coordinate) => {
          const pixel = view.project(...coordinate);
          left = Math.min(left, pixel[0]);
          right = Math.max(right, pixel[0]);
          top = Math.min(top, pixel[1]);
          bottom = Math.max(bottom, pixel[1]);
          return pixel;
        }),
      );
      const scene = surface.scene;
      const patch =
        point[0] !== origin[0] || point[1] !== origin[1]
          ? scene.paintVertexPreview(ctx, view.transform, [left, top, right, bottom], {
              ...draft.geometry,
              next: draft.next,
            })
          : undefined;
      if (patch) {
        const [x, y, u, v] = patch;
        const canvas = scene.canvas;
        if (masked?.canvas !== canvas) {
          reveal();
          masked = { canvas, original: canvas.style.clipPath };
        }
        // Mask the committed pixels underneath transparent fills, including the old stroke.
        canvas.style.clipPath = `polygon(evenodd,0 0,100% 0,100% 100%,0 100%,0 0,${x}px ${y}px,${u}px ${y}px,${u}px ${v}px,${x}px ${v}px,${x}px ${y}px)`;
      } else reveal();
      for (const neighbors of lines) {
        ctx.beginPath();
        for (const pixel of neighbors) {
          ctx.moveTo(...point);
          ctx.lineTo(...pixel);
        }
        ctx.stroke();
      }
      marker(ctx, point, 5);
      return patch ?? ([left - 8, top - 8, right + 8, bottom + 8] as const);
    } else if (sketch.length) {
      ctx.beginPath();
      ctx.moveTo(...view.project(...sketch[0]));
      for (let i = 1; i < sketch.length; i++) ctx.lineTo(...view.project(...sketch[i]));
      if (hover) ctx.lineTo(...view.project(...hover));
      ctx.stroke();
      for (const point of sketch) marker(ctx, view.project(...point), 3);
      if (hover && snapped) marker(ctx, view.project(...hover), 5);
    } else if (hover && (tools.active() !== 'draw' || snapped))
      marker(ctx, view.project(...hover), 4);
  }
  function cancel() {
    for (const pending of advancedWrites)
      pending.abort(new EmapError('CANCELLED', 'Advanced edit cancelled'));
    advancedWrites.clear();
    surface.prepareVertexPaint();
    publishing?.rollback();
    publishing = undefined;
    reveal();
    draft?.endPreview();
    draft = undefined;
    sketch = [];
    sketchDatasetId = undefined;
    hover = undefined;
    overlay.clear();
  }
  function start(input: EditableVertex, detach: boolean) {
    cancel();
    if (!input?.displayCrs)
      throw new EmapError('INVALID_INPUT', 'Expected a vertex with a display CRS');
    const original = structuredClone(input);
    const { snapshot, vertex, feature } = original;
    if (!equalsCRS(original.displayCrs, surface.camera.crs)) conflict();
    if (scope && !sameLayer(scope, feature))
      throw new EmapError('TARGET_OUT_OF_SCOPE', 'Choose a vertex in the active layer');
    const state = catalog.state;
    const entry = state.datasets.get(snapshot.datasetId);
    if (!entry || snapshot.generation !== entry.generation || snapshot.revision !== entry.revision)
      conflict();
    const { dataset, layer: targetLayer, row: targetRow } = state.layers.row(feature);
    let geometry: MovingGeometry;
    if (dataset !== entry.dataset) conflict();
    const neighbors: XY[][] = [];
    let ids: string[];
    function collectNeighbors(
      owners: readonly FeatureRef[],
      vertices: ReadonlyMap<number, readonly number[]>,
    ) {
      const arcs = surface.displayOf(dataset).arcs;
      if (!arcs) conflict();
      for (const owner of owners) {
        const { layer, row } = state.layers.row(owner);
        if (layer.geometry_type !== 'polyline' && layer.geometry_type !== 'polygon') conflict();
        const { featureOffsets, partOffsets, arcIds } = layer.shapes;
        const adjacent: XY[] = [];
        const first = partOffsets[featureOffsets[row]];
        const end = partOffsets[featureOffsets[row + 1]];
        for (let i = first; i < end; i++) {
          const id = arcIds[i] < 0 ? ~arcIds[i] : arcIds[i];
          const positions = vertices.get(id);
          if (!positions) continue;
          const start = arcs.ii[id];
          for (const at of positions) {
            if (at > start) adjacent.push([arcs.xx[at - 1], arcs.yy[at - 1]]);
            if (at + 1 < start + arcs.nn[id]) adjacent.push([arcs.xx[at + 1], arcs.yy[at + 1]]);
          }
        }
        neighbors.push(adjacent);
      }
    }
    let source: DragSource | undefined;
    if ('arcId' in vertex) {
      if (
        vertex.datasetId !== snapshot.datasetId ||
        vertex.generation !== snapshot.generation ||
        vertex.topologyRevision !== entry.topologyRevision
      )
        conflict();
      const footprint = incidence(dataset, vertex, {
        candidates: (x, y) => catalog.index(dataset).endpointCandidates(x, y),
      });
      if (!detach) {
        source = { dataset, target: vertex, footprint };
      }
      if (
        !footprint.features.some(
          (ref) => sameLayer(ref, feature) && ref.featureId === feature.featureId,
        )
      )
        throw new EmapError('TARGET_OUT_OF_SCOPE', 'Vertex not in selected feature');
      const owners = detach ? [feature] : footprint.features;
      ids = [...new Set(owners.map((ref) => ref.sourceId))];
      requireEditable(state, caller, ids);
      collectNeighbors(owners, footprint.vertices);
      geometry = {
        datasetId: dataset.id,
        rows: detach ? new Map([[targetLayer.id, [targetRow]]]) : footprint.rows,
        positions: footprint.vertices,
      };
    } else {
      if (!sameLayer(vertex.feature, feature) || vertex.feature.featureId !== feature.featureId)
        conflict();
      geometry = {
        datasetId: dataset.id,
        rows: new Map([[targetLayer.id, [targetRow]]]),
        pointIndex: vertex.pointIndex,
      };
      ids = [feature.sourceId];
      requireEditable(state, caller, ids);
    }
    const signal = caller.signal;
    const allowed = caller.require('edit', ids, 'vertex.move').then(() => {
      caller.checkpoint(signal);
      if (draft !== current) return;
      if (catalog.state.datasets.get(snapshot.datasetId) !== entry) conflict();
      current.approved = true;
      overlay.invalidate();
    });
    const current: Draft = {
      geometry,
      endPreview: catalog.memory.beginPreview(),
      detach,
      original,
      neighbors,
      source,
      signal,
      approved: false,
      allowed,
      next: original.coordinate,
    };
    draft = current;
    return allowed.catch((error: unknown) => {
      if (draft === current) cancel();
      throw error;
    });
  }
  function preview(position: XY) {
    if (!draft) return;
    if (!position.every(Number.isFinite))
      throw new EmapError('INVALID_INPUT', 'Invalid edit position');
    draft.next = [...position];
    if (draft.approved) overlay.invalidate();
  }
  async function finish(): Promise<CommitOutcome> {
    const pending = draft;
    if (!pending || pending.finishing) return { changed: false };
    pending.finishing = true;
    try {
      await pending.allowed;
      if (draft !== pending) return { changed: false };
      const { snapshot, vertex, coordinate } = pending.original;
      const { next, signal } = pending;
      if (next[0] === coordinate[0] && next[1] === coordinate[1]) return { changed: false };
      const dataset = catalog.state.datasets.get(snapshot.datasetId)?.dataset;
      const native = dataset?.info.crs;
      if (!native) conflict();
      const { displayCrs } = pending.original;
      let position = next;
      if (next.length !== 2 || !equalsCRS(displayCrs, native)) {
        [position] = await projectPositions(displayCrs, native, [next], signal, catalog.adapters);
      }
      if (draft !== pending) return { changed: false };
      caller.checkpoint(signal);
      if (catalog.state.datasets.get(snapshot.datasetId)?.dataset !== dataset) conflict();
      let change: Change = { type: 'vertex.move', target: vertex, coordinate: position };
      if (pending.detach && 'arcId' in vertex) {
        const { feature } = pending.original;
        const { dataset, layer, row } = catalog.state.layers.row(feature);
        const arcs = dataset.arcs;
        if (!arcs) conflict();
        const source = arcs.ii[vertex.arcId] + vertex.offset;
        const x = arcs.xx[source],
          y = arcs.yy[source];
        const geometry = featureGeometry(layer, row, arcs);
        if (!geometry || geometry.type === 'GeometryCollection') conflict();
        function replace(input: unknown) {
          if (!Array.isArray(input)) return;
          if (typeof input[0] === 'number') {
            if (input[0] === x && input[1] === y) {
              input[0] = position[0];
              input[1] = position[1];
            }
          } else for (const item of input) replace(item);
        }
        replace(geometry.coordinates);
        change = { type: 'feature.replace', target: feature, geometry };
      }
      const transaction = mutation.begin();
      publishing = transaction;
      if (pending.source) {
        const stage = prepareVertexMove(transaction, pending.source, snapshot);
        if (stage) {
          const commit = stage(position);
          if (commit && surface.canPaintVertex) surface.prepareVertexPaint(commit);
        } else await transaction.stage(change);
      } else await transaction.stage(change);
      if (draft !== pending) return { changed: false };
      const result = await transaction.commit();
      if (result.changed) reserveSpare();
      return result;
    } finally {
      if (draft === pending) cancel();
    }
  }

  // A browser may deliver a closing click, another click and a dblclick for the same draft.
  let committing: XY[] | undefined;
  function finishSketch() {
    const path = sketch;
    if (!path.length || committing === path) return;
    committing = path;
    void completeSketch()
      .catch(report)
      .finally(() => {
        if (committing === path) committing = undefined;
      });
  }
  async function completeSketch() {
    const target = scope;
    if (!target || !sketch.length) return;
    const snapshot = mutation.snapshot(target);
    const { dataset, layer } = catalog.state.layers.exact(target.sourceId, target.dataLayerId);
    const path = sketch;
    const signal = caller.signal;
    if (!dataset.info.crs || layer.geometry_type === 'table')
      throw new EmapError('INVALID_INPUT', 'Choose a spatial target layer');
    const positions = await projectPositions(
      surface.camera.crs,
      dataset.info.crs,
      path,
      signal,
      catalog.adapters,
    );
    if (path !== sketch) return;
    const geometry =
      layer.geometry_type === 'point'
        ? { type: 'Point', coordinates: positions[0] }
        : layer.geometry_type === 'polyline'
          ? { type: 'LineString', coordinates: positions }
          : { type: 'Polygon', coordinates: [readSketch(positions, true)] };
    caller.checkpoint(signal);
    await mutation.apply({
      base: [snapshot],
      changes: [{ type: 'feature.insert', target, geometry, properties }],
    });
    cancel();
  }
  const service: EditingService = {
    get previewing() {
      return !!draft || !!sketch.length;
    },
    getTarget: () => scope && { ...scope },
    setTarget: (target, defaults) => {
      if (target) {
        caller.assertRead(target.sourceId);
        catalog.state.layers.exact(target.sourceId, target.dataLayerId);
      }
      const next = defaults && structuredClone(defaults);
      const changed = scope && target ? !sameLayer(scope, target) : scope !== target;
      cancel();
      scope = target && { ...target };
      properties = next;
      if (changed) surface.fire('tool', { active: tools.active() });
    },
    nearestVertex: (pixel, tolerance) => nearestVertex(surface, pixel, tolerance, scope),
    setSnapping(options) {
      hover = undefined;
      snapped = false;
      overlay.invalidate();
      if (options && (!Number.isFinite(options.pixels) || options.pixels <= 0))
        throw new EmapError('INVALID_INPUT', 'Use a finite positive pixel radius');
      if (options?.layer) {
        caller.assertRead(options.layer.sourceId);
        catalog.state.layers.exact(options.layer.sourceId, options.layer.dataLayerId);
      }
      snapping = options && structuredClone(options);
    },
    snap,
    setDetached(enabled) {
      cancel();
      detached = enabled;
    },
    beginVertex: async (input, options) => start(input, options?.detach ?? detached),
    preview,
    finish,
    cancel,
    advanced: async (input) => {
      if (scope && !sameLayer(input.target, scope))
        throw new EmapError('TARGET_OUT_OF_SCOPE', 'Select a layer in the active editing scope');
      const pending = new AbortController();
      advancedWrites.add(pending);
      try {
        return await mutation.advanced(input, pending.signal);
      } finally {
        advancedWrites.delete(pending);
      }
    },
    deleteSelected: async () => {
      const targets = getSelection();
      if (scope && targets.some((target) => !sameLayer(scope!, target)))
        throw new EmapError('TARGET_OUT_OF_SCOPE', 'The selection includes another layer');
      return mutation.apply({
        base: targets.map((target) => mutation.snapshot(target)),
        changes: targets.map((target) => ({ type: 'feature.delete', target })),
      });
    },
  };
  const vertexTool: Tool = {
    id: 'vertex',
    cancel,
    pointerDown(event) {
      const hit = service.nearestVertex(event.pixel);
      if (!hit) return false;
      void service.beginVertex(hit).catch(report);
      return true;
    },
    pointerMove(event) {
      if (draft) preview(snap(event.pixel, true)?.coordinate ?? event.coordinate);
      else {
        hover = service.nearestVertex(event.pixel)?.coordinate;
        overlay.invalidate();
      }
    },
    async pointerUp(event) {
      const position = snap(event.pixel, true)?.coordinate ?? event.coordinate;
      preview(position);
      await finish();
    },
  };
  const drawTool: Tool = {
    id: 'draw',
    cancel,
    click(event) {
      if (!scope) {
        report(new EmapError('INVALID_INPUT', 'Set an editing target first'));
        return;
      }
      const { layer, dataset } = catalog.state.layers.exact(scope.sourceId, scope.dataLayerId);
      if (!sketch.length) sketchDatasetId = dataset.id;
      if (layer.geometry_type === 'polygon' && sketch.length >= 3) {
        const [x, y] = surface.camera.view.project(...sketch[0]);
        if (Math.hypot(x - event.pixel[0], y - event.pixel[1]) <= 12) {
          finishSketch();
          return;
        }
      }
      const last = sketch.at(-1);
      const position = snap(event.pixel)?.coordinate ?? event.coordinate;
      if (!last || last[0] !== position[0] || last[1] !== position[1]) sketch.push(position);
      if (layer.geometry_type === 'point') finishSketch();
      overlay.invalidate();
    },
    pointerMove(event) {
      const match = snap(event.pixel);
      snapped = !!match;
      hover = match?.coordinate ?? event.coordinate;
      overlay.invalidate();
    },
    doubleClick() {
      finishSketch();
    },
    key(key) {
      if (key === 'Enter') {
        finishSketch();
        return true;
      }
      if (key === 'Backspace') {
        sketch.pop();
        overlay.invalidate();
        return true;
      }
    },
  };
  function onCommit({ receipt: { impact } }: CatalogCommit) {
    if (spareDataset && impact.datasets.some((change) => change.datasetId === spareDataset))
      releaseSpare();
    const datasetId =
      draft?.original.snapshot.datasetId ?? (sketch.length ? sketchDatasetId : undefined);
    if (datasetId && impact.datasets.some((change) => change.datasetId === datasetId)) cancel();
  }
  const unregister: Array<() => void> = [];
  function dispose() {
    catalog.off<CatalogCommit>('commit', onCommit);
    surface
      .off('tool', reserveSpare)
      .off('access-changed', releaseSpare)
      .off('access-changed', cancel)
      .off('crs', cancel);
    disposeResources([...unregister, releaseSpare, cancel, () => overlay.dispose()]);
  }
  try {
    unregister.push(tools.register(vertexTool));
    unregister.push(tools.register(drawTool));
    catalog.on<CatalogCommit>('commit', onCommit);
    surface
      .on('tool', reserveSpare)
      .on('access-changed', releaseSpare)
      .on('access-changed', cancel)
      .on('crs', cancel);
    return { service, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
