import type { DataAdapters } from '../../../domain/data/adapters';
import type { VectorDataset, DataLayer } from '../../../domain/data/dataset';
import { groupRings } from '../../../domain/data/geometry';
import type { MapshaperDataset, PathShape } from '../../../shared/types/mapshaper-types';

export async function createEditSession(
  dataset: VectorDataset,
  layer: DataLayer,
  adapters: DataAdapters,
  signal?: AbortSignal,
) {
  const session = await adapters.editPaths(dataset, layer);
  signal?.throwIfAborted();
  return session;
}

export function readPathGeometry(
  shape: PathShape,
  arcs: NonNullable<MapshaperDataset['arcs']>,
  polygon: boolean,
): object {
  const parts = shape.map((part) => {
    const coords: Array<[number, number]> = [];
    for (const id of part) {
      const iter = arcs.getArcIter(id);
      let skip = coords.length > 0;
      while (iter.hasNext()) {
        if (!skip) coords.push([iter.x, iter.y]);
        skip = false;
      }
    }
    return coords;
  });
  if (!polygon)
    return parts.length === 1
      ? { type: 'LineString', coordinates: parts[0] }
      : { type: 'MultiLineString', coordinates: parts };
  const polygons = groupRings(parts);
  for (const polygon of polygons) for (const ring of polygon) ring.reverse();
  return polygons.length === 1
    ? { type: 'Polygon', coordinates: polygons[0] }
    : { type: 'MultiPolygon', coordinates: polygons };
}
