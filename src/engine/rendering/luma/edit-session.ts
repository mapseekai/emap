import { EventDispatcher } from '../../../shared/events';
import { DatasetSpatialIndex } from '../../query/spatial/dataset-index';
import type { VectorDataset, XY } from '../../../domain/data/dataset';
import { findArcIdForVertex, refreshArcBounds } from '../../../domain/data/arcs';
import { normalizePointShape } from '../../../domain/source/layer-utils';
import { Bounds } from '../../../domain/geo/bounds';
import { AffineTransform } from '../../../domain/geo/transform';
import {
  absArcId,
  bumpEditVersion,
  type ArcCollection,
  type MapshaperDataFactory,
  type MapshaperDataset,
  type MapshaperLayer,
  type PathShape,
} from '../../../shared/types/mapshaper-types';
import { readPart, type Point } from './geometry';
import type { CoordinatePatch } from './edit-patch';

interface VertexEditOperations extends Pick<MapshaperDataFactory, 'createDataTable'> {
  getDatasetBounds(dataset: MapshaperDataset): {
    xmin: number;
    ymin: number;
    xmax: number;
    ymax: number;
  };
  findNearestVertices(point: XY, shape: PathShape, arcs: ArcCollection): number[];
  snapVertices(ids: number[], point: XY, arcs: ArcCollection): void;
  exportFileContent(
    dataset: MapshaperDataset,
    options: { format: 'geojson'; gj2008: boolean },
  ): { content: string | Uint8Array | ArrayBuffer }[];
}

export interface VertexHandle {
  position: [number, number];
  vertex?: number;
  component?: number;
}
interface EditTarget {
  vertices: number[];
  points: { layer: number; feature: number; component: number }[];
}
export interface VertexDraft {
  target: EditTarget;
  from: [number, number];
  to: [number, number];
}
interface EditedRow {
  readonly layer: number;
  readonly id: number;
}

class VertexHistory {
  private moves: VertexDraft[] = [];
  private cursor = 0;
  canUndo() {
    return this.cursor > 0;
  }
  canRedo() {
    return this.cursor < this.moves.length;
  }
  size() {
    return this.cursor;
  }
  push(move: VertexDraft) {
    this.moves.length = this.cursor;
    this.moves.push(move);
    if (this.moves.length > 200) this.moves.shift();
    this.cursor = this.moves.length;
  }
  undo() {
    if (this.canUndo()) return this.moves[--this.cursor];
  }
  redo() {
    if (this.canRedo()) return this.moves[this.cursor++];
  }
  clear() {
    this.moves = [];
    this.cursor = 0;
  }
}

export class LumaEditSession extends EventDispatcher {
  private selection: EditedRow | null = null;
  private readonly index: DatasetSpatialIndex;
  private readonly moves = new VertexHistory();
  get history(): Pick<VertexHistory, 'canRedo' | 'canUndo' | 'size'> {
    return this.moves;
  }
  private transform = new AffineTransform();

  private handles: VertexHandle[] = [];
  private disposed = false;
  draft: VertexDraft | null = null;
  constructor(
    readonly dataset: MapshaperDataset,
    geometry: Pick<VectorDataset, 'layers' | 'arcs'>,
    private readonly adapter: VertexEditOperations,
  ) {
    super();
    this.index = new DatasetSpatialIndex({
      kind: 'vector',
      id: 'editor',
      name: 'editor',
      info: {},
      ...geometry,
    });
  }
  setView(transform: AffineTransform): void {
    this.transform = transform;
  }
  get selected(): EditedRow | null {
    return this.selection;
  }
  get layer(): MapshaperLayer | null {
    return this.selection ? this.dataset.layers[this.selection.layer] : null;
  }
  extent(): Bounds {
    const box = this.adapter.getDatasetBounds(this.dataset);
    return new Bounds(box.xmin, box.ymin, box.xmax, box.ymax);
  }
  get vertexHandles(): readonly VertexHandle[] {
    return this.handles;
  }
  get properties(): Record<string, unknown> {
    const ref = this.selected,
      table = this.layer?.data;
    return ref ? (table?.getRecordAt?.(ref.id) ?? table?.getRecords?.()[ref.id] ?? {}) : {};
  }
  pick(point: [number, number]): EditedRow | null {
    if (this.disposed || this.draft) return this.selected;
    const index = this.index;
    const { mx, my } = this.transform;
    const [x, y] = this.transform.unproject(...point);
    for (let i = index.dataset.layers.length - 1; i >= 0; i--) {
      const layer = index.dataset.layers[i];
      const hit = index.pick(layer, x, y, layer.geometry_type === 'point' ? 7 : 3, undefined, [
        1 / Math.abs(mx),
        1 / Math.abs(my),
      ])[0];
      if (hit) {
        this.selectId(i, hit.row);
        return this.selected;
      }
    }
    this.select(null);
    return this.selected;
  }
  select(ref: EditedRow | null): void {
    if (this.disposed) return;
    this.cancel();
    if (
      ref &&
      (!Number.isSafeInteger(ref.layer) ||
        !Number.isSafeInteger(ref.id) ||
        ref.id < 0 ||
        !this.dataset.layers[ref.layer]?.shapes?.[ref.id])
    )
      throw new Error('Feature does not exist');
    this.selection = ref ? Object.freeze({ ...ref }) : null;

    this.refreshHandles();
    this.fire('selectionchange');
  }
  selectId(layer: number, id: number): void {
    this.select({ layer, id });
  }
  private refreshHandles(): void {
    this.handles = [];
    const ref = this.selected,
      layer = this.layer;
    const shape = ref && layer?.shapes?.[ref.id];
    if (!shape) return;
    if (layer!.geometry_type === 'point') {
      this.handles = normalizePointShape(shape).map((p, component) => ({
        position: [p[0], p[1]],
        component,
      }));
    } else {
      const data = this.dataset.arcs?.getVertexData?.();
      if (!data) return;
      const seen = new Set<number>();
      for (const part of shape as PathShape)
        for (const arc of part) {
          const id = absArcId(arc),
            start = data.ii[id],
            end = start + data.nn[id];
          for (let vertex = start; vertex < end; vertex++)
            if (!seen.has(vertex)) {
              seen.add(vertex);
              this.handles.push({ vertex, position: [data.xx[vertex], data.yy[vertex]] });
            }
        }
    }
  }
  selectionBounds(): Bounds {
    const bounds = new Bounds();
    for (const handle of this.handles) bounds.mergePoint(...handle.position);
    return bounds;
  }
  paths(): readonly (readonly Point[])[] {
    const ref = this.selected,
      layer = this.layer,
      arcs = this.dataset.arcs;
    const shape = ref && layer?.shapes?.[ref.id];
    return shape && arcs && layer!.geometry_type !== 'point'
      ? (shape as PathShape).map((part) => readPart(arcs, part))
      : [];
  }
  nearest(point: [number, number], radius = 9): VertexHandle | null {
    let best: VertexHandle | null = null,
      distance = radius * radius;
    for (const handle of this.handles) {
      const p = this.transform.project(...handle.position);
      const d = (p[0] - point[0]) ** 2 + (p[1] - point[1]) ** 2;
      if (d < distance) {
        distance = d;
        best = handle;
      }
    }
    return best;
  }
  begin(point: [number, number]): VertexDraft | null {
    if (this.disposed || this.draft || !this.selected) return null;
    const handle = this.nearest(point);
    if (!handle) return null;
    const target: EditTarget = { vertices: [], points: [] };
    if (handle.vertex !== undefined) {
      const arcs = this.dataset.arcs!;
      target.vertices = this.adapter.findNearestVertices(
        handle.position,
        this.layer!.shapes![this.selected.id] as PathShape,
        arcs,
      );
      if (!target.vertices.length) throw new Error('No original topology node found');
    } else
      target.points.push({
        layer: this.selected.layer,
        feature: this.selected.id,
        component: handle.component!,
      });
    this.draft = { target, from: [...handle.position], to: [...handle.position] };
    return this.draft;
  }
  move(point: [number, number]): void {
    if (!this.draft) return;
    const to = this.transform.unproject(...point);
    if (to.every(Number.isFinite)) this.draft.to = to;
  }
  previewPaths(): Point[][] {
    if (!this.draft) return [];
    const { target, from, to } = this.draft,
      data = this.dataset.arcs?.getVertexData?.();
    if (target.points.length) return [[from, to]];
    if (!data) return [];
    const ids = new Set(target.vertices),
      segments = new Set<number>(),
      paths: Point[][] = [];
    const position = (id: number): Point => (ids.has(id) ? to : [data.xx[id], data.yy[id]]);
    for (const id of ids) {
      const arc = findArcIdForVertex(id, data),
        first = data.ii[arc],
        last = first + data.nn[arc] - 1;
      if (id > first) segments.add(id - 1);
      if (id < last) segments.add(id);
    }
    for (const id of segments) paths.push([position(id), position(id + 1)]);
    return paths;
  }
  cancel(): void {
    this.draft = null;
  }
  commit(): CoordinatePatch | null {
    const draft = this.draft;
    this.draft = null;
    if (!draft || this.disposed || draft.from.every((v, i) => v === draft.to[i])) return null;
    const patch = this.apply(draft.target, draft.to);
    this.moves.push(draft);
    return patch;
  }
  undo(): CoordinatePatch | null {
    this.cancel();
    const action = this.moves.undo();
    return action ? this.apply(action.target, action.from) : null;
  }
  redo(): CoordinatePatch | null {
    this.cancel();
    const action = this.moves.redo();
    return action ? this.apply(action.target, action.to) : null;
  }
  private apply(target: EditTarget, value: Point): CoordinatePatch {
    if (target.vertices.length)
      this.adapter.snapVertices(target.vertices, [value[0], value[1]], this.dataset.arcs!);
    else {
      const part = target.points[0];
      const coordinate = normalizePointShape(
        this.dataset.layers[part.layer].shapes![part.feature]!,
      )[part.component];
      coordinate[0] = value[0];
      coordinate[1] = value[1];
    }
    bumpEditVersion(this.dataset);
    this.refreshHandles();
    const data = this.dataset.arcs?.getVertexData?.();
    const patch: CoordinatePatch = {
      revision: this.dataset.editVersion ?? 0,
      vertices: target.vertices.map((id) => ({ id, x: data!.xx[id], y: data!.yy[id] })),
      points: target.points.map((p) => {
        const c = normalizePointShape(this.dataset.layers[p.layer].shapes![p.feature]!)[
          p.component
        ];
        return { ...p, x: c[0], y: c[1] };
      }),
    };
    const geometry = this.index.dataset;
    const arcs = new Set<number>();
    for (const vertex of patch.vertices) {
      const arc = findArcIdForVertex(vertex.id, data!);
      const native = geometry.arcs!;
      native.xx[vertex.id] = vertex.x;
      native.yy[vertex.id] = vertex.y;
      arcs.add(arc);
    }
    for (const arc of arcs) refreshArcBounds(geometry.arcs!, arc);
    const rows = new Map<string, number[]>();
    for (const point of patch.points) {
      const layer = geometry.layers[point.layer];
      if (layer.geometry_type !== 'point') throw Error('Expected a point layer');
      const at = layer.shapes.featureOffsets[point.feature] + point.component;
      layer.shapes.xx[at] = point.x;
      layer.shapes.yy[at] = point.y;
      rows.set(layer.id, [point.feature]);
    }
    this.index.update(geometry, { arcs: [...arcs], rows });
    this.fire('geometrychange', { patch });
    return patch;
  }
  exportSelected(): string {
    const ref = this.selected,
      layer = this.layer;
    if (!ref || !layer) throw new Error('Select one feature first');
    // Keep native source units. GeoJSON 2008 supports the input CRS member; RFC 7946 requires WGS84.
    const options = { format: 'geojson', gj2008: true } as const;
    const info = {
      ...this.dataset.info,
      input_geojson_crs: this.dataset.info?.crs_string
        ? { type: 'name', properties: { name: this.dataset.info.crs_string } }
        : undefined,
    };
    const files = this.adapter.exportFileContent(
      {
        ...this.dataset,
        info,
        layers: [
          {
            ...layer,
            shapes: [layer.shapes![ref.id]],
            data: this.adapter.createDataTable([{ ...this.properties }]),
          },
        ],
      },
      options,
    );
    const content = files[0]?.content;
    if (content === undefined) throw new Error('No GeoJSON export generated');
    return typeof content === 'string' ? content : new TextDecoder().decode(content);
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancel();
    this.selection = null;
    this.moves.clear();
    this.handles = [];
    this.index.dispose();
  }
}
