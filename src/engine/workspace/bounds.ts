import { arcIndex } from '../../domain/data/arcs';
import type { ArcCollection, DataLayer } from '../../domain/data/dataset';
import { Bounds } from '../../domain/geo/bounds';
import type { Extent } from '../../domain/style/view';
import { EmapError } from '../../shared/emap-error';
import { featureBox } from '../query/spatial/columns';
import type { LocatedLayer } from './layers';

export function rowBounds(layer: DataLayer, row: number, arcs?: ArcCollection): Extent | undefined {
  if (layer.shapes && layer.geometry_type !== 'point' && !arcs)
    throw new EmapError('INVALID_INPUT', 'Expected native arc bounds');
  const bounds = featureBox(layer, arcs, row);
  if (bounds[0] <= bounds[2] && bounds[1] <= bounds[3]) return bounds;
}

export function extentOf(
  layers: readonly LocatedLayer[],
  rows?: ReadonlyMap<string, readonly number[]>,
): Extent | undefined {
  const bounds = new Bounds();
  for (const { dataset, layer } of layers) {
    if (rows) {
      for (const row of rows.get(layer.id) ?? []) {
        const extent = rowBounds(layer, row, dataset.arcs);
        if (!extent) continue;
        bounds.mergePoint(extent[0], extent[1]);
        bounds.mergePoint(extent[2], extent[3]);
      }
    } else if (layer.geometry_type === 'point') {
      const { xx, yy } = layer.shapes;
      for (let i = 0; i < xx.length; i++) bounds.mergePoint(xx[i], yy[i]);
    } else if (layer.geometry_type !== 'table' && dataset.arcs) {
      const { bb, nn } = dataset.arcs;
      for (const value of layer.shapes.arcIds) {
        const arc = arcIndex(value);
        if (!nn[arc]) continue;
        const i = 4 * arc;
        bounds.mergePoint(bb[i], bb[i + 1]);
        bounds.mergePoint(bb[i + 2], bb[i + 3]);
      }
    }
  }
  if (bounds.hasBounds()) return [bounds.xmin, bounds.ymin, bounds.xmax, bounds.ymax];
}
