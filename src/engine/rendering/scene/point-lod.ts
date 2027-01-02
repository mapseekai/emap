import type { DataLayer } from '../../../domain/data/dataset';
import type { Box, SpatialHit } from '../../query/spatial/dataset-index';
import type { DatasetView, DatasetSpatialIndex } from '../geometry/dataset-painter';
import type { VectorLayerSpecification } from '../../../domain/style/specification';

type PointLayer = Extract<DataLayer, { geometry_type: 'point' }>;
export interface PointSelection {
  readonly rows: number[];
  readonly parts: Map<number, number[] | null>;
  readonly token: symbol;
  readonly candidates: number;
  readonly submitted: number;
}

interface Entry {
  readonly index: DatasetSpatialIndex;
  readonly revision: number;
  readonly layer: PointLayer;
  readonly size: number;
  readonly extent: Box;
  readonly width: number;
  readonly height: number;
  readonly bounds: Box;
  readonly selection: PointSelection;
}

function select(
  index: DatasetSpatialIndex,
  layer: PointLayer,
  view: DatasetView,
  bounds: Box,
  size: number,
  accept: (row: number) => boolean,
): PointSelection {
  const { xx, yy, featureOffsets } = layer.shapes;
  const [xmin, ymin, xmax, ymax] = view.box;
  const sx = view.width / (xmax - xmin),
    sy = view.height / (ymax - ymin);
  const stride =
    Math.ceil(((bounds[2] - xmin) * sx) / size) - Math.floor(((bounds[0] - xmin) * sx) / size) + 1;
  const numericKey =
    Number.isSafeInteger(stride) &&
    stride * (((bounds[3] - bounds[1]) * sy) / size + 2) < Number.MAX_SAFE_INTEGER;
  const cells = new Set<number | string>();
  const rows: number[] = [];
  const parts = new Map<number, number[] | null>();
  let candidates = 0;
  for (const row of index.search(layer, bounds)) {
    if (!accept(row)) continue;
    const start = featureOffsets[row],
      end = featureOffsets[row + 1];
    let selected: number[] | undefined;
    for (let at = start; at < end; at++) {
      const x = xx[at],
        y = yy[at];
      if (x < bounds[0] || y < bounds[1] || x > bounds[2] || y > bounds[3]) continue;
      candidates++;
      const column = Math.floor(((x - xmin) * sx) / size);
      const line = Math.floor(((ymax - y) * sy) / size);
      const key = numericKey
        ? line * stride + column
        : Number.isFinite(column) && Number.isFinite(line)
          ? column + ',' + line
          : x + ',' + y;
      if (cells.has(key)) continue;
      cells.add(key);
      if (end === start + 1) {
        rows.push(row);
        parts.set(row, null);
      } else {
        if (!selected) {
          selected = [];
          rows.push(row);
          parts.set(row, selected);
        }
        selected.push(at);
      }
    }
  }
  return { rows, parts, candidates, submitted: cells.size, token: Symbol() };
}

export class PointLodCache {
  private entries = new WeakMap<VectorLayerSpecification, Entry>();
  private builds = 0;
  private cacheHits = 0;
  private candidates = 0;
  private submitted = 0;
  begin() {
    this.candidates = 0;
    this.submitted = 0;
  }
  query(
    layer: PointLayer,
    index: DatasetSpatialIndex,
    spec: VectorLayerSpecification,
    view: DatasetView,
    bounds: Box,
    size: number,
    accept: (row: number) => boolean,
  ) {
    let entry = this.entries.get(spec);
    if (
      entry &&
      entry.layer === layer &&
      entry.index === index &&
      entry.revision === index.revision &&
      entry.size === size &&
      entry.extent.every((v, i) => view.box[i] === v) &&
      entry.width === view.width &&
      entry.height === view.height &&
      entry.bounds.every((v, i) => bounds[i] === v)
    )
      this.cacheHits++;
    else {
      entry = {
        index,
        layer,
        revision: index.revision,
        size,
        extent: [...view.box],
        width: view.width,
        height: view.height,
        bounds,
        selection: select(index, layer, view, bounds, size, accept),
      };
      this.entries.set(spec, entry);
      this.builds++;
    }
    this.candidates += entry.selection.candidates;
    this.submitted += entry.selection.submitted;
    return entry.selection;
  }
  stats() {
    return {
      builds: this.builds,
      cacheHits: this.cacheHits,
      candidates: this.candidates,
      submitted: this.submitted,
    };
  }
  clear() {
    this.entries = new WeakMap();
  }
}

export function pickPoints(
  layer: PointLayer,
  selection: PointSelection,
  x: number,
  y: number,
  dx: number,
  dy: number,
  limit: number,
): SpatialHit[] {
  const { xx, yy, featureOffsets } = layer.shapes;
  const hits: SpatialHit[] = [];
  for (const row of selection.rows) {
    const start = featureOffsets[row];
    const parts = selection.parts.get(row);
    let nearest = Infinity,
      pointIndex = 0;
    const count = parts?.length ?? 1;
    for (let i = 0; i < count; i++) {
      const at = parts ? parts[i] : start;
      const u = (xx[at] - x) / dx,
        v = (yy[at] - y) / dy;
      if (Math.abs(u) > limit || Math.abs(v) > limit) continue;
      const distance = Math.hypot(u, v);
      if (distance < nearest) {
        nearest = distance;
        pointIndex = at - start;
      }
    }
    if (nearest < Infinity && nearest <= limit) hits.push({ row, distance: nearest, pointIndex });
  }
  return hits.sort((a, b) => a.distance - b.distance || b.row - a.row);
}
