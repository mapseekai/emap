import type { ArcBounds, PackedGroups } from '../../../domain/data/spatial-rebuild';
import Flatbush from 'flatbush';
import type { ArcCollection } from '../../../domain/data/dataset';
import { radixOrder } from '../../../shared/radix-order';
import type { Box } from './columns';

const GROUP_SIZE = 16;

export function hilbert(x: number, y: number): number {
  let key = 0;
  for (let bit = 32768; bit > 0; bit >>>= 1) {
    const right = Number((x & bit) !== 0),
      top = Number((y & bit) !== 0);
    key += bit * bit * ((3 * right) ^ top);
    if (!top) {
      if (right) {
        x = 65535 - x;
        y = 65535 - y;
      }
      const previous = x;
      x = y;
      y = previous;
    }
  }
  return key;
}

function buildOrder({ bb, nn }: ArcBounds): { order: Uint32Array; regular: number } {
  let xmin = Infinity,
    ymin = Infinity,
    xmax = -Infinity,
    ymax = -Infinity,
    count = 0;
  for (let id = 0; id < nn.length; id++) {
    if (!nn[id]) continue;
    const i = id * 4;
    xmin = Math.min(xmin, bb[i]);
    ymin = Math.min(ymin, bb[i + 1]);
    xmax = Math.max(xmax, bb[i + 2]);
    ymax = Math.max(ymax, bb[i + 3]);
    count++;
  }
  const order = new Uint32Array(count);
  const width = xmax - xmin,
    height = ymax - ymin;
  let regular = 0,
    long = count;
  for (let id = 0; id < nn.length; id++) {
    if (!nn[id]) continue;
    const i = id * 4;
    if (bb[i + 2] - bb[i] > width / 16 || bb[i + 3] - bb[i + 1] > height / 16) order[--long] = id;
    else order[regular++] = id;
  }
  const keys = new Uint32Array(regular);
  for (let i = 0; i < regular; i++) {
    const k = order[i] * 4;
    const x = width ? Math.floor(((bb[k] - xmin + (bb[k + 2] - xmin)) * 32767.5) / width) : 0;
    const y = height ? Math.floor(((bb[k + 1] - ymin + (bb[k + 3] - ymin)) * 32767.5) / height) : 0;
    keys[i] = hilbert(x, y);
  }
  const permutation = radixOrder(keys);
  for (let i = 0; i < regular; i++) keys[i] = order[permutation[i]];
  order.set(keys);
  return { order, regular };
}

export function intersectsArc(arcs: ArcCollection, id: number, box: Box): boolean {
  const i = id * 4,
    bb = arcs.bb;
  return (
    arcs.nn[id] > 0 &&
    bb[i] <= box[2] &&
    bb[i + 1] <= box[3] &&
    bb[i + 2] >= box[0] &&
    bb[i + 3] >= box[1]
  );
}

export class ArcGroups {
  readonly order: Uint32Array;
  readonly regular: number;
  readonly count: number;
  readonly regularGroups: number;
  private readonly tree?: Flatbush;
  readonly changed = new Set<number>();
  candidates = 0;
  groupsVisited = 0;

  constructor(arcs: ArcBounds | PackedGroups) {
    const { order, regular } = 'order' in arcs ? arcs : buildOrder(arcs);
    this.order = order;
    this.regular = regular;
    this.regularGroups = Math.ceil(regular / GROUP_SIZE);
    this.count = this.regularGroups + order.length - regular;
    if ('order' in arcs) {
      if (arcs.tree) this.tree = Flatbush.from(arcs.tree);
      return;
    }
    if (!this.count) return;
    const tree = new Flatbush(this.count);
    const bb = arcs.bb;
    for (let group = 0; group < this.count; group++) {
      let xmin = Infinity,
        ymin = Infinity,
        xmax = -Infinity,
        ymax = -Infinity;
      for (let i = this.start(group); i < this.end(group); i++) {
        const at = order[i] * 4;
        xmin = Math.min(xmin, bb[at]);
        ymin = Math.min(ymin, bb[at + 1]);
        xmax = Math.max(xmax, bb[at + 2]);
        ymax = Math.max(ymax, bb[at + 3]);
      }
      tree.add(xmin, ymin, xmax, ymax);
    }
    tree.finish();
    this.tree = tree;
  }
  start(group: number): number {
    return group < this.regularGroups
      ? group * GROUP_SIZE
      : this.regular + group - this.regularGroups;
  }
  end(group: number): number {
    return group < this.regularGroups
      ? Math.min(this.regular, (group + 1) * GROUP_SIZE)
      : this.start(group) + 1;
  }
  pack(): PackedGroups {
    return { order: this.order, regular: this.regular, tree: this.tree?.data };
  }
  get bytes(): number {
    return this.order.byteLength + (this.tree?.data.byteLength ?? 0);
  }
  search(arcs: ArcCollection, box: Box): number[] {
    const ids: number[] = [];
    const groups = this.tree?.search(...box) ?? [];
    this.groupsVisited += groups.length;
    for (const group of groups) {
      const end = this.end(group);
      this.candidates += end - this.start(group);
      for (let i = this.start(group); i < end; i++) {
        const id = this.order[i];
        if (!this.changed.has(id) && intersectsArc(arcs, id, box)) ids.push(id);
      }
    }
    for (const id of this.changed) if (intersectsArc(arcs, id, box)) ids.push(id);
    return ids;
  }
}
