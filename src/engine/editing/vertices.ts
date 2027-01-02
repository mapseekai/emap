import {
  activeArcs,
  incidence,
  retainTopology,
  stageNodeJoin,
  type EndpointCandidates,
  type Incidence,
} from '../query/spatial/incidence';
import { moveArcVertex, refreshArcBounds } from '../../domain/data/arcs';
import type {
  ArcCollection,
  DataLayer,
  PointShapes,
  VectorDataset,
  XY,
} from '../../domain/data/dataset';
import type { FeatureRef, VertexRef } from '../../domain/data/references';
import { checkedOffset, validatePathRow } from '../../domain/data/validate';
import type { Change } from '../../domain/edit/changes';
import { EmapError } from '../../shared/emap-error';
import type { ComputeMemory } from '../compute/memory';
import type { SpatialChanges } from '../query/spatial/dataset-index';
import { LayerRegistry } from '../workspace/layers';

export type VertexChange = Extract<
  Change,
  { type: 'vertex.move' | 'node.move' | 'vertex.insert' | 'vertex.delete' }
>;
function invalid(message: string): never {
  throw new EmapError('INVALID_INPUT', message);
}
function position(point: XY) {
  if (point.length !== 2 || !point.every(Number.isFinite))
    invalid('A finite XY position is required');
}
function validateRow(layer: DataLayer, row: number, arcs: ArcCollection) {
  if (layer.geometry_type !== 'polyline' && layer.geometry_type !== 'polygon') return;
  validatePathRow(layer.shapes, arcs, row, layer.geometry_type === 'polygon');
}

type Resize = Extract<VertexChange, { type: 'vertex.insert' | 'vertex.delete' }>;

interface BatchLease {
  readonly memory: ComputeMemory;
  readonly releases: Array<() => void>;
}

/** Addresses within one change set refer to the original forward arc. Insert after the
 * anchor. A removed address cannot also be moved or serve as an insertion anchor. */
class VertexBatch {
  readonly edits = new Map<number, Resize>();
  readonly rows = new Map<string, Set<number>>();
  readonly moved = new Set<number>();
  readonly touched = new Set<number>();
  readonly resizedLayers = new Set<string>();

  add(arcs: ArcCollection, change: Resize) {
    const { arcId, offset } = change.target;
    if (offset === arcs.nn[arcId] - 1 || (change.type === 'vertex.delete' && offset === 0))
      invalid('Cannot change a shared endpoint using an interior edit');
    const index = arcs.ii[arcId] + offset;
    if (this.edits.has(index) || (change.type === 'vertex.delete' && this.moved.has(index)))
      invalid('Conflicting edits at the same vertex address');
    this.edits.set(index, change);
  }

  affect(rows: ReadonlyMap<string, readonly number[]>) {
    for (const [layer, indices] of rows) {
      let affected = this.rows.get(layer);
      if (!affected) this.rows.set(layer, (affected = new Set()));
      for (const row of indices) affected.add(row);
    }
  }

  constructor(private readonly lease?: BatchLease) {}

  pack(input: ArcCollection): ArcCollection {
    let size = input.xx.length;
    for (const change of this.edits.values()) size += change.type === 'vertex.insert' ? 1 : -1;
    const bytes =
      input.nn.byteLength +
      input.ii.byteLength +
      input.bb.byteLength +
      2 * Float64Array.BYTES_PER_ELEMENT * checkedOffset(size);
    const reserve = this.lease?.memory.claim('message', bytes);
    let arcs: ArcCollection;
    try {
      arcs = this.reorder(input, size);
    } finally {
      reserve?.();
    }
    if (this.lease) {
      const { memory, releases } = this.lease;
      releases.push(memory.pin('message', [arcs.nn, arcs.ii, arcs.xx, arcs.yy, arcs.bb]));
    }
    return arcs;
  }

  private reorder(input: ArcCollection, size: number): ArcCollection {
    const nn = input.nn.slice();
    for (const change of this.edits.values()) {
      const id = change.target.arcId;
      const delta = change.type === 'vertex.insert' ? 1 : -1;
      nn[id] += delta;
    }
    const ii = new Uint32Array(nn.length);
    for (let id = 1; id < nn.length; id++) ii[id] = checkedOffset(ii[id - 1] + nn[id - 1]);
    const xx = new Float64Array(size);
    const yy = new Float64Array(size);
    let read = 0;
    let write = 0;
    for (const [index, change] of [...this.edits].sort(([a], [b]) => a - b)) {
      const end = change.type === 'vertex.insert' ? index + 1 : index;
      xx.set(input.xx.subarray(read, end), write);
      yy.set(input.yy.subarray(read, end), write);
      write += end - read;
      if (change.type === 'vertex.insert') {
        xx[write] = change.coordinate[0];
        yy[write] = change.coordinate[1];
        write++;
      }
      read = index + 1;
    }
    xx.set(input.xx.subarray(read), write);
    yy.set(input.yy.subarray(read), write);
    const arcs = { nn, ii, xx, yy, bb: input.bb.slice() };
    for (const id of this.touched) refreshArcBounds(arcs, id);
    return arcs;
  }
}

function validateSegments(arcs: ArcCollection, id: number) {
  const first = arcs.ii[id],
    end = first + arcs.nn[id];
  for (let i = first + 1; i < end; i++)
    if (arcs.xx[i] === arcs.xx[i - 1] && arcs.yy[i] === arcs.yy[i - 1])
      invalid('The edit would collapse a segment');
}

interface VertexOutcome {
  dataset: VectorDataset;
  affected: readonly FeatureRef[];
  spatial: SpatialChanges;
  topology: boolean;
}

export interface DragSource {
  readonly dataset: VectorDataset;
  readonly target: VertexRef;
  readonly footprint: Incidence;
}

function dragIncidence(dataset: VectorDataset, change: VertexChange, drag?: DragSource) {
  if (
    drag?.dataset !== dataset ||
    change.type !== 'vertex.move' ||
    !('arcId' in change.target) ||
    'endpointId' in change.target
  )
    return;
  const { target } = change;
  const { target: original, footprint } = drag;
  if (
    target.datasetId === original.datasetId &&
    target.generation === original.generation &&
    target.topologyRevision === original.topologyRevision &&
    target.arcId === original.arcId &&
    target.offset === original.offset
  )
    return footprint;
}

export class VertexEdits {
  readonly #owned = new WeakSet<ArcCollection | PointShapes>();
  #batch?: VertexBatch;

  constructor(
    private readonly copy: (...columns: Float64Array[]) => Float64Array[] = (...columns) =>
      columns.map((column) => column.slice()),
  ) {}

  beginBatch(lease?: BatchLease) {
    this.#batch = new VertexBatch(lease);
  }

  finish(dataset: VectorDataset) {
    const batch = this.#batch;
    this.#batch = undefined;
    if (!batch?.touched.size) return;
    if (!dataset.arcs) invalid('Expected path geometry');
    const arcs = batch.edits.size ? batch.pack(dataset.arcs) : dataset.arcs;
    for (const id of batch.touched) validateSegments(arcs, id);
    for (const layer of dataset.layers)
      for (const row of batch.rows.get(layer.id) ?? []) validateRow(layer, row, arcs);
    if (!batch.edits.size) return;
    this.#owned.add(arcs);
    const next = { ...dataset, arcs };
    retainTopology(dataset, next);
    return { dataset: next, layers: batch.resizedLayers };
  }

  apply(
    dataset: VectorDataset,
    change: VertexChange,
    check: (features: readonly FeatureRef[]) => void,
    candidates: EndpointCandidates,
    drag?: DragSource,
  ): VertexOutcome | undefined {
    if ('coordinate' in change) position(change.coordinate);
    if (change.type === 'vertex.move' && 'feature' in change.target) {
      const { feature, pointIndex } = change.target;
      check([feature]);
      const { layer, row } = new LayerRegistry([dataset]).row(feature);
      if (layer.geometry_type !== 'point') invalid('Expected point geometry');
      const { featureOffsets, xx, yy } = layer.shapes;
      const index = featureOffsets[row] + pointIndex;
      if (!Number.isInteger(pointIndex) || pointIndex < 0 || index >= featureOffsets[row + 1])
        invalid('Invalid point offset');
      const [x, y] = change.coordinate;
      if (xx[index] === x && yy[index] === y) return;
      let shapes = layer.shapes;
      if (!this.#owned.has(shapes)) {
        const [xCopy, yCopy] = this.copy(xx, yy);
        shapes = { featureOffsets, xx: xCopy, yy: yCopy };
      }
      this.#owned.add(shapes);
      shapes.xx[index] = x;
      shapes.yy[index] = y;
      const next =
        shapes === layer.shapes
          ? dataset
          : {
              ...dataset,
              layers: dataset.layers.map((value) =>
                value === layer ? { ...layer, shapes } : value,
              ),
            };
      return {
        dataset: next,
        affected: [feature],
        spatial: { rows: new Map([[layer.id, [row]]]) },
        topology: false,
      };
    }
    const previous = dataset.arcs;
    if (!previous || 'feature' in change.target) invalid('Expected path geometry');
    const resized = change.type === 'vertex.insert' || change.type === 'vertex.delete';
    const { features, rows, vertices } =
      dragIncidence(dataset, change, drag) ??
      incidence(dataset, change.target, {
        moveNode: !resized,
        candidates,
      });
    if (resized) {
      check(features);
      if (!this.#batch) invalid('Missing vertex batch');
      this.#batch.add(previous, change);
      this.#batch.affect(rows);
      this.#batch.touched.add(change.target.arcId);
      for (const id of rows.keys()) this.#batch.resizedLayers.add(id);
      return {
        dataset,
        affected: features,
        spatial: { rows, arcs: [...vertices.keys()] },
        topology: false,
      };
    }
    let destination: number | undefined;
    let affected = features;
    const [x, y] = change.coordinate;
    const first = vertices.values().next().value?.[0];
    if (first === undefined) invalid('Missing vertex');
    if (this.#batch?.edits.get(first)?.type === 'vertex.delete')
      invalid('Cannot move a deleted vertex');
    this.#batch?.moved.add(first);
    if (previous.xx[first] === x && previous.yy[first] === y) return;
    const target = change.target;
    const movesEndpoint =
      'endpointId' in target ||
      target.offset === 0 ||
      target.offset === previous.nn[target.arcId] - 1;
    if (movesEndpoint) {
      const nearby = candidates(x, y);
      for (const id of activeArcs(dataset, nearby)) {
        if (previous.nn[id] < 2) continue;
        const start = previous.ii[id];
        const end = start + previous.nn[id] - 1;
        const side =
          previous.xx[start] === x && previous.yy[start] === y
            ? 0
            : previous.xx[end] === x && previous.yy[end] === y
              ? 1
              : undefined;
        if (side === undefined) continue;
        const owners = incidence(
          dataset,
          { ...target, endpointId: id * 2 + side },
          {
            candidates: () => nearby,
          },
        ).features;
        const known = new Set(
          features.map((ref) => JSON.stringify([ref.dataLayerId, ref.featureId])),
        );
        affected = features.concat(
          owners.filter((ref) => !known.has(JSON.stringify([ref.dataLayerId, ref.featureId]))),
        );
        destination = id * 2 + side;
        break;
      }
    }
    check(affected);
    let arcs = previous;
    if (!this.#owned.has(previous)) {
      const [xx, yy, bb] = this.copy(previous.xx, previous.yy, previous.bb);
      arcs = { nn: previous.nn, ii: previous.ii, xx, yy, bb };
    }
    this.#owned.add(arcs);
    for (const [id, indices] of vertices) for (const i of indices) moveArcVertex(arcs, id, i, x, y);
    if (this.#batch) {
      this.#batch.affect(rows);
      for (const id of vertices.keys()) this.#batch.touched.add(id);
    } else {
      for (const [id, indices] of vertices) {
        const start = arcs.ii[id],
          end = start + arcs.nn[id];
        for (const i of indices) {
          if (i > start && arcs.xx[i - 1] === x && arcs.yy[i - 1] === y)
            invalid('The edit would collapse a segment');
          if (i + 1 < end && arcs.xx[i + 1] === x && arcs.yy[i + 1] === y)
            invalid('The edit would collapse a segment');
        }
      }
      for (const layer of dataset.layers)
        for (const row of rows.get(layer.id) ?? []) validateRow(layer, row, arcs);
    }
    const topology = destination !== undefined;
    const next = arcs === previous && !topology ? dataset : { ...dataset, arcs };
    if (destination !== undefined) {
      const from =
        'endpointId' in target ? target.endpointId : 2 * target.arcId + Number(target.offset !== 0);
      stageNodeJoin(dataset, next, from, destination);
    } else retainTopology(dataset, next);
    return { dataset: next, affected, spatial: { rows, arcs: [...vertices.keys()] }, topology };
  }
}
