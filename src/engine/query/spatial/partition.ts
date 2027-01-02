import Flatbush from 'flatbush';
import type { DataLayer, VectorDataset } from '../../../domain/data/dataset';
import { radixOrder } from '../../../shared/radix-order';
import { type ArcGroups, hilbert } from './arc-groups';
import { type Box, featureBox } from './columns';
import { intersects } from './feature-tree';

const MAX_VERTICES = 262144;
const MAX_ROWS = 8192;
const PICK_RUN = 16;

function pathGroups(layer: DataLayer, groups: ArcGroups, count: number): Uint32Array {
  const keys = new Uint32Array(layer.featureIds.length);
  if (layer.geometry_type !== 'polyline') return keys;
  const { featureOffsets, partOffsets, arcIds } = layer.shapes;
  const rank = new Uint32Array(count);
  for (let group = 0; group < groups.count; group++) {
    for (let i = groups.start(group); i < groups.end(group); i++) rank[groups.order[i]] = group + 1;
  }
  for (let row = 0; row < keys.length; row++) {
    const start = partOffsets[featureOffsets[row]];
    if (start === partOffsets[featureOffsets[row + 1]]) continue;
    const signed = arcIds[start];
    keys[row] = rank[signed < 0 ? ~signed : signed];
  }
  return keys;
}

function vertexCost(dataset: VectorDataset, layer: DataLayer, row: number): number {
  if (!layer.shapes) return 0;
  const { featureOffsets } = layer.shapes;
  if (layer.geometry_type === 'point') return featureOffsets[row + 1] - featureOffsets[row];
  const { arcs } = dataset;
  if (!arcs) return 0;
  const { partOffsets, arcIds } = layer.shapes;
  let vertices = 0;
  for (let i = partOffsets[featureOffsets[row]]; i < partOffsets[featureOffsets[row + 1]]; i++) {
    const id = arcIds[i];
    vertices += arcs.nn[id < 0 ? ~id : id];
  }
  return vertices;
}

export class FeaturePartition {
  readonly order: Uint32Array;
  readonly chunkForRow: Uint32Array;
  readonly offsets: Uint32Array;
  readonly boxes: Float64Array;
  readonly versions: Uint32Array;
  private readonly tree?: Flatbush;
  private readonly moved = new Set<number>();
  private readonly runs: Float64Array;
  constructor(
    dataset: VectorDataset,
    layer: DataLayer,
    readonly ordered: boolean,
    spatial: boolean,
    groups?: ArcGroups,
  ) {
    const size = layer.featureIds.length;
    const scratch: [number, number, number, number] = [0, 0, 0, 0];
    this.runs = new Float64Array(Math.ceil(size / PICK_RUN) * 4);
    const bounds = new Float64Array(ordered ? 0 : 4 * size);
    let xmin = Infinity,
      ymin = Infinity,
      xmax = -Infinity,
      ymax = -Infinity;
    if (!ordered)
      for (let row = 0; row < size; row++) {
        const box = featureBox(layer, dataset.arcs, row, scratch);
        bounds.set(box, row * 4);
        xmin = Math.min(xmin, box[0]);
        ymin = Math.min(ymin, box[1]);
        xmax = Math.max(xmax, box[2]);
        ymax = Math.max(ymax, box[3]);
      }
    const width = xmax - xmin,
      height = ymax - ymin;
    const keys = groups
      ? pathGroups(layer, groups, dataset.arcs?.nn.length ?? 0)
      : new Uint32Array(size);
    if (!ordered && !groups) {
      for (let i = 0; i < size; i++) {
        const k = 4 * i;
        const x = width
          ? Math.floor(((bounds[k] - xmin + (bounds[k + 2] - xmin)) * 32767.5) / width)
          : 0;
        const y = height
          ? Math.floor(((bounds[k + 1] - ymin + (bounds[k + 3] - ymin)) * 32767.5) / height)
          : 0;
        keys[i] = spatial ? hilbert(x, y) : (x >>> 12) + 16 * (y >>> 12);
      }
    }
    this.order = ordered ? keys : radixOrder(keys);
    this.chunkForRow = new Uint32Array(size);
    const offsets: number[] = [],
      boxes: number[] = [];
    let cost = 0,
      left = Infinity,
      bottom = Infinity,
      right = -Infinity,
      top = -Infinity;
    for (let i = 0; i < size; i++) {
      if (ordered) this.order[i] = i;
      const row = this.order[i],
        k = 4 * row;
      const vertices = vertexCost(dataset, layer, row);
      const sameGroup = groups && i > 0 && keys[row] === keys[this.order[i - 1]];
      const span =
        spatial &&
        !ordered &&
        !sameGroup &&
        (Math.max(right, bounds[k + 2]) - Math.min(left, bounds[k]) > width / 16 ||
          Math.max(top, bounds[k + 3]) - Math.min(bottom, bounds[k + 1]) > height / 16);
      if (
        !i ||
        cost + vertices > MAX_VERTICES ||
        i - offsets[offsets.length - 1] >= (ordered ? 1024 : MAX_ROWS) ||
        (groups &&
          !sameGroup &&
          (keys[row] > groups.regularGroups || keys[this.order[i - 1]] > groups.regularGroups)) ||
        span ||
        (!spatial && !ordered && keys[row] !== keys[this.order[i - 1]])
      ) {
        if (i) boxes.push(left, bottom, right, top);
        offsets.push(i);
        cost = 0;
        left = Infinity;
        bottom = Infinity;
        right = -Infinity;
        top = -Infinity;
      }
      this.chunkForRow[row] = offsets.length - 1;
      cost += vertices;
      const box = ordered ? featureBox(layer, dataset.arcs, row, scratch) : undefined;
      const l = box ? box[0] : bounds[k],
        b = box ? box[1] : bounds[k + 1],
        r = box ? box[2] : bounds[k + 2],
        t = box ? box[3] : bounds[k + 3];
      left = Math.min(left, l);
      bottom = Math.min(bottom, b);
      right = Math.max(right, r);
      top = Math.max(top, t);
      const at = Math.floor(i / PICK_RUN) * 4;
      if (i % PICK_RUN === 0) {
        this.runs[at] = l;
        this.runs[at + 1] = b;
        this.runs[at + 2] = r;
        this.runs[at + 3] = t;
      } else {
        this.runs[at] = Math.min(this.runs[at], l);
        this.runs[at + 1] = Math.min(this.runs[at + 1], b);
        this.runs[at + 2] = Math.max(this.runs[at + 2], r);
        this.runs[at + 3] = Math.max(this.runs[at + 3], t);
      }
    }
    this.versions = new Uint32Array(offsets.length);
    if (size) boxes.push(left, bottom, right, top);
    this.boxes = Float64Array.from(boxes);
    offsets.push(size);
    this.offsets = Uint32Array.from(offsets);
    if (!this.versions.length) return;
    if (spatial && this.versions.length > 256) {
      this.tree = new Flatbush(this.versions.length);
      for (let k = 0; k < this.boxes.length; k += 4)
        this.tree.add(this.boxes[k], this.boxes[k + 1], this.boxes[k + 2], this.boxes[k + 3]);
    }
    this.tree?.finish();
  }
  private measure(
    dataset: VectorDataset,
    layer: DataLayer,
    id: number,
    prepared?: ReadonlyMap<number, Box>,
  ): Box {
    let left = Infinity,
      bottom = Infinity,
      right = -Infinity,
      top = -Infinity;
    const end = this.offsets[id + 1];
    const runs = this.runs;
    const scratch: [number, number, number, number] = [0, 0, 0, 0];
    for (let i = this.offsets[id]; i < end; ) {
      // Runs are aligned to the whole layout, so boundary rows can share a run with another chunk.
      if (i % PICK_RUN === 0 && i + PICK_RUN <= end) {
        const run = i / PICK_RUN;
        const values = prepared?.get(run) ?? runs;
        const k = values === runs ? run * 4 : 0;
        left = Math.min(left, values[k]);
        bottom = Math.min(bottom, values[k + 1]);
        right = Math.max(right, values[k + 2]);
        top = Math.max(top, values[k + 3]);
        i += PICK_RUN;
      } else {
        const box = featureBox(layer, dataset.arcs, this.order[i], scratch);
        left = Math.min(left, box[0]);
        bottom = Math.min(bottom, box[1]);
        right = Math.max(right, box[2]);
        top = Math.max(top, box[3]);
        i++;
      }
    }
    return [left, bottom, right, top];
  }

  private runBox(
    dataset: VectorDataset,
    layer: DataLayer,
    run: number,
    scratch: [number, number, number, number],
  ): Box {
    const first = run * PICK_RUN;
    const last = Math.min(this.order.length, first + PICK_RUN);
    let left = Infinity,
      bottom = Infinity,
      right = -Infinity,
      top = -Infinity;
    for (let i = first; i < last; i++) {
      const box = featureBox(layer, dataset.arcs, this.order[i], scratch);
      left = Math.min(left, box[0]);
      bottom = Math.min(bottom, box[1]);
      right = Math.max(right, box[2]);
      top = Math.max(top, box[3]);
    }
    return [left, bottom, right, top];
  }

  /** Measure sparse vertex owners against a private candidate without modifying the live layout. */
  prepareMove(dataset: VectorDataset, layer: DataLayer, rows: readonly number[]) {
    if (!this.ordered || layer.geometry_type !== 'polygon' || !rows.length || rows.length > 32)
      return;
    const runs = new Map<number, Box>();
    const changed = new Set<number>();
    const scratch: [number, number, number, number] = [0, 0, 0, 0];
    for (const row of rows) {
      if (!Number.isInteger(row) || row < 0 || row >= this.order.length) return;
      changed.add(this.chunkForRow[row]);
      const run = Math.floor(row / PICK_RUN);
      if (!runs.has(run)) runs.set(run, this.runBox(dataset, layer, run, scratch));
    }
    const chunks = Array.from(changed, (id) => ({
      id,
      version: this.versions[id],
      box: this.measure(dataset, layer, id, runs),
    }));
    return () => {
      for (const { id, version } of chunks) if (this.versions[id] !== version) return false;
      for (const [run, box] of runs) this.runs.set(box, run * 4);
      for (const { id, box } of chunks) {
        this.boxes.set(box, id * 4);
        this.versions[id]++;
        if (this.tree) this.moved.add(id);
      }
      return true;
    };
  }
  update(dataset: VectorDataset, layer: DataLayer, rows: readonly number[]): void {
    const changed = new Set<number>();
    const runs = new Set<number>();
    for (const row of rows) {
      const chunk = this.chunkForRow[row];
      if (this.ordered) runs.add(Math.floor(row / PICK_RUN));
      else if (!changed.has(chunk)) {
        for (let i = this.offsets[chunk]; i < this.offsets[chunk + 1]; i += PICK_RUN)
          runs.add(Math.floor(i / PICK_RUN));
        runs.add(Math.floor((this.offsets[chunk + 1] - 1) / PICK_RUN));
      }
      changed.add(chunk);
    }
    const scratch: [number, number, number, number] = [0, 0, 0, 0];
    for (const run of runs) this.runs.set(this.runBox(dataset, layer, run, scratch), run * 4);
    for (const id of changed) {
      this.versions[id]++;
      this.boxes.set(this.measure(dataset, layer, id), id * 4);
      if (this.tree) this.moved.add(id);
    }
  }
  visible(box: Box): number[] {
    const visible: number[] = [];
    if (this.tree) {
      for (const id of this.tree.search(...box)) if (!this.moved.has(id)) visible.push(id);
      for (const id of this.moved) if (this.overlaps(id, box)) visible.push(id);
      return visible.sort((a, b) => a - b);
    }
    for (let id = 0; id < this.versions.length; id++) if (this.overlaps(id, box)) visible.push(id);
    return visible;
  }
  search(dataset: VectorDataset, layer: DataLayer, box: Box) {
    const rows: number[] = [];
    const scratch: [number, number, number, number] = [0, 0, 0, 0];
    const [xmin, ymin, xmax, ymax] = box;
    const b = this.runs;
    const jobs = this.visible(box);
    for (const chunk of jobs) {
      const first = this.offsets[chunk],
        end = this.offsets[chunk + 1];
      for (let at = Math.floor(first / PICK_RUN); at * PICK_RUN < end; at++) {
        const k = at * 4;
        if (b[k] > xmax || b[k + 1] > ymax || b[k + 2] < xmin || b[k + 3] < ymin) continue;
        const stop = Math.min(end, (at + 1) * PICK_RUN);
        for (let i = Math.max(first, at * PICK_RUN); i < stop; i++) {
          const row = this.order[i];
          if (intersects(featureBox(layer, dataset.arcs, row, scratch), box)) rows.push(row);
        }
      }
    }
    if (!this.ordered) rows.sort((a, b) => a - b);
    return rows;
  }
  get queryBytes() {
    return this.runs.byteLength;
  }
  private overlaps(id: number, box: Box): boolean {
    const i = 4 * id;
    const b = this.boxes;
    return (
      b[i] <= box[2] &&
      b[i + 1] <= box[3] &&
      b[i + 2] >= box[0] &&
      b[i + 3] >= box[1] &&
      b[i] <= b[i + 2] &&
      b[i + 1] <= b[i + 3]
    );
  }
  get bytes(): number {
    return (
      this.order.byteLength +
      this.chunkForRow.byteLength +
      this.boxes.byteLength +
      this.offsets.byteLength +
      this.versions.byteLength +
      (this.tree?.data.byteLength ?? 0)
    );
  }
}
