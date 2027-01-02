import type { ArcBounds, LayerBounds, PackedFeatures } from '../../../domain/data/spatial-rebuild';
import Flatbush from 'flatbush';
import type { ArcCollection, DataLayer } from '../../../domain/data/dataset';
import { featureBox, type Box } from './columns';

export class FeatureTree {
  private readonly tree?: Flatbush;
  private readonly rows?: Uint32Array;
  readonly changed = new Set<number>();
  readonly count: number;
  constructor(layer: LayerBounds | PackedFeatures, arcs?: ArcBounds) {
    if ('count' in layer) {
      this.count = layer.count;
      this.rows = layer.rows;
      if (layer.tree) this.tree = Flatbush.from(layer.tree);
      return;
    }
    const offsets = layer.shapes?.featureOffsets;
    this.count = offsets ? offsets.length - 1 : 0;
    if (!offsets || !this.count) return;
    let valid = 0;
    for (let i = 0; i < this.count; i++) if (offsets[i] < offsets[i + 1]) valid++;
    if (!valid) return;
    const tree = new Flatbush(valid);
    if (valid !== this.count) this.rows = new Uint32Array(valid);
    let inserted = 0;
    for (let row = 0; row < this.count; row++) {
      if (offsets[row] === offsets[row + 1]) continue;
      const box = featureBox(layer, arcs, row);
      const leaf = tree.add(...box);
      if (leaf !== inserted) throw new RangeError('Unverified feature leaf mapping');
      inserted++;
      if (this.rows) this.rows[leaf] = row;
    }
    tree.finish();
    this.tree = tree;
  }
  pack(): PackedFeatures {
    return { count: this.count, rows: this.rows, tree: this.tree?.data };
  }
  get bytes(): number {
    return (this.rows?.byteLength ?? 0) + (this.tree?.data.byteLength ?? 0);
  }
  search(layer: DataLayer, arcs: ArcCollection | undefined, box: Box): number[] {
    const tree = this.tree;
    if (
      tree &&
      !this.changed.size &&
      box[0] <= tree.minX &&
      box[1] <= tree.minY &&
      box[2] >= tree.maxX &&
      box[3] >= tree.maxY
    ) {
      return this.rows ? Array.from(this.rows) : Array.from({ length: this.count }, (_, i) => i);
    }
    const rows = tree?.search(...box) ?? [];
    let next = 0;
    for (const leaf of rows) {
      const row = this.rows?.[leaf] ?? leaf;
      if (!this.changed.has(row)) rows[next++] = row;
    }
    rows.length = next;
    for (const row of this.changed) {
      if (intersects(featureBox(layer, arcs, row), box)) rows.push(row);
    }
    return rows.sort((a, b) => a - b);
  }
}

export function intersects(a: Box, b: Box): boolean {
  return (
    a[0] <= a[2] && a[1] <= a[3] && a[0] <= b[2] && a[1] <= b[3] && a[2] >= b[0] && a[3] >= b[1]
  );
}
