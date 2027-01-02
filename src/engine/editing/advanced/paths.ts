import type { DataAdapters } from '../../../domain/data/adapters';
import type { VectorDataset, DataLayer } from '../../../domain/data/dataset';
import type { AdvancedEdit } from '../../../domain/edit/advanced';
import { createEditSession, readPathGeometry } from './session';
import type { PathShape } from '../../../shared/types/mapshaper-types';
import { isPathLayer } from '../../../shared/types/mapshaper-types';
import { isFiniteCoordinate, validatePolygon } from '../../map/ops/geometry-2d';
import { splitSelectedPolylines } from '../../map/ops/split-selected-line';
import { splitSelectedPolygons } from '../../map/ops/split-selected-polygon';
import { reshapeSelectedPolygon } from '../../map/ops/reshape-selected-polygon';
import { reshapeSelectedPolylines } from '../../map/ops/reshape-selected-line';
import { addHole, appendPart, editPart } from './parts';
import { completeFaces, readSketch } from './sketch';

type PrivateChange =
  | { action: 'replace'; row: number; geometry: object }
  | { action: 'insert'; origin?: number; geometry: object }
  | { action: 'delete'; row: number };

type PathEdit = Exclude<
  AdvancedEdit,
  { type: 'mergeSelected' | 'moveSelected' | 'rotateSelected' | 'scaleSelected' }
>;

export async function mergeGeometry(
  dataset: VectorDataset,
  layer: DataLayer,
  rows: number[],
  adapters: DataAdapters,
  signal?: AbortSignal,
): Promise<object> {
  const session = await createEditSession(dataset, layer, adapters, signal);
  const merged = await session.dissolve(rows);
  const result = merged.layers[0];
  if (!isPathLayer(result) || !merged.arcs || result.shapes?.length !== 1 || !result.shapes[0])
    throw new RangeError('Merge must yield one geometry');
  return readPathGeometry(result.shapes[0], merged.arcs, layer.geometry_type === 'polygon');
}

export async function planPathEdits(
  dataset: VectorDataset,
  layer: DataLayer,
  input: PathEdit,
  selected: number[],
  adapters: DataAdapters,
  signal?: AbortSignal,
): Promise<PrivateChange[]> {
  const { copy, adapter } = await createEditSession(dataset, layer, adapters, signal);
  const work = copy.layers[0];
  const arcs = copy.arcs;
  if (!arcs || !isPathLayer(work) || !work.shapes) throw new RangeError('No path geometry');
  const polygon = work.geometry_type === 'polygon';
  const geometry = (shape: PathShape) => {
    if (!copy.arcs || !shape.length) throw new RangeError('Empty output geometry');
    if (polygon) validatePolygon(shape, copy.arcs, adapter);
    return readPathGeometry(shape, copy.arcs, polygon);
  };
  const replace = (row: number, shape: PathShape): PrivateChange => ({
    action: 'replace',
    row,
    geometry: geometry(shape),
  });
  switch (input.type) {
    case 'addRing': {
      if (!polygon) throw new RangeError('Rings require polygon geometry');
      const result = addHole(work, arcs, adapter, input.ring);
      return [replace(result.row, result.shape)];
    }
    case 'deleteRing':
    case 'fillRing':
    case 'deletePart': {
      if (!polygon && input.type !== 'deletePart')
        throw new RangeError('Rings require polygon geometry');
      const result = editPart(work, arcs, adapter, input);
      if (result.insert)
        return [{ action: 'insert', origin: result.row, geometry: geometry(result.shape) }];
      if (!result.shape.length) return [{ action: 'delete', row: result.row }];
      return [replace(result.row, result.shape)];
    }
    case 'addPart':
      return [
        replace(selected[0], appendPart(work, arcs, adapter, selected[0], input.coordinates)),
      ];
    case 'splitSelected': {
      const ids = new Set(selected);
      const cutter = input.cutter;
      if (cutter.type === 'point' && !isFiniteCoordinate(cutter.coordinates))
        throw new TypeError('Expected a finite cut point');
      if (cutter.type === 'polyline') readSketch(cutter.coordinates);
      if (polygon && cutter.type !== 'polyline')
        throw new RangeError('Polygon split requires a line');
      const results =
        cutter.type === 'polyline' && polygon
          ? splitSelectedPolygons(copy, 0, ids, cutter, adapter)
          : splitSelectedPolylines(copy, 0, ids, cutter, adapter);
      const edits: PrivateChange[] = [];
      for (const result of results) {
        signal?.throwIfAborted();
        if (result.pieces.length < 2) continue;
        const pieces = result.pieces.map((shape) => ({
          shape,
          size: polygon
            ? adapter.getShapeArea(shape, arcs)
            : adapter.getShapePerimeter(shape, arcs),
        }));
        pieces.sort((left, right) => right.size - left.size);
        edits.push(replace(result.featureId, pieces[0].shape));
        for (const piece of pieces.slice(1))
          edits.push({
            action: 'insert',
            origin: result.featureId,
            geometry: geometry(piece.shape),
          });
      }
      return edits;
    }
    case 'autoCompletePolygon':
      return completeFaces(copy, work, readSketch(input.line), adapter).map(
        ({ shape, origin }) => ({
          action: 'insert',
          origin,
          geometry: geometry(shape),
        }),
      );
    case 'reshapeSelected': {
      const line = readSketch(input.line);
      const result: PrivateChange[] = [];
      const rows = new Set<number>();
      for (const row of selected) {
        signal?.throwIfAborted();
        if (!work.shapes[row]) continue;
        if (polygon) {
          const shape = reshapeSelectedPolygon(copy, 0, row, line, adapter);
          if (shape) result.push(replace(row, shape));
        } else rows.add(row);
      }
      if (!polygon)
        for (const item of reshapeSelectedPolylines(copy, 0, rows, line, adapter))
          result.push(replace(item.featureId, item.shape));
      return result;
    }
    default:
      throw new TypeError('Unsupported path edit');
  }
}
