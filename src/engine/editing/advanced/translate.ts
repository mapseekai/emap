import { AffineTransform } from '../../../domain/geo/transform';
import { arcIndex, createArcCollection } from '../../../domain/data/arcs';
import type {
  ArcCollection,
  DataLayer,
  FeatureId,
  VectorDataset,
  XY,
} from '../../../domain/data/dataset';
import { createNodeIndex } from '../../../domain/data/nodes';
import { checkedOffset, validateVectorDataset } from '../../../domain/data/validate';
import type { FeatureRef } from '../../../domain/data/references';
import type { Change, ChangeKind } from '../../../domain/edit/changes';
import type { FeatureOutcome } from './features';

export type SelectionChange = Extract<
  Change,
  { type: 'feature.translate' | 'feature.rotate' | 'feature.scale' }
>;
export function isTransform(change: Change): change is SelectionChange {
  return (
    change.type === 'feature.translate' ||
    change.type === 'feature.rotate' ||
    change.type === 'feature.scale'
  );
}

interface Placement {
  readonly key: string;
  readonly transform: Pick<AffineTransform, 'project'>;
}

function finite(coords: XY) {
  if (
    !Array.isArray(coords) ||
    coords.length !== 2 ||
    !Number.isFinite(coords[0]) ||
    !Number.isFinite(coords[1])
  )
    throw new RangeError('Expected two finite XY values');
}

function placement(change: SelectionChange): Placement | undefined {
  if (change.type === 'feature.translate') {
    const { delta } = change;
    finite(delta);
    if (!delta[0] && !delta[1]) return;
    const transform = new AffineTransform();
    transform.translate(delta[0], delta[1]);
    return { key: 'move:' + delta.join(','), transform };
  }
  finite(change.anchor);
  const [x, y] = change.anchor;
  if (change.type === 'feature.rotate') {
    if (!Number.isFinite(change.degrees)) throw new RangeError('Expected finite rotation degrees');
    let angle = change.degrees % 360;
    if (angle > 180) angle -= 360;
    if (angle <= -180) angle += 360;
    if (!angle) return;
    return {
      key: 'rotate:' + angle + ':' + x + ',' + y,
      transform: AffineTransform.rotation(angle, x, y),
    };
  }
  if (!Number.isFinite(change.factor) || change.factor <= 0)
    throw new RangeError('Expected a finite positive scale');
  if (change.factor === 1) return;
  return {
    key: 'scale:' + change.factor + ':' + x + ',' + y,
    transform: AffineTransform.scaling(change.factor, x, y),
  };
}

function markOwners(
  dataset: VectorDataset,
  selected: Map<DataLayer, Map<number, Placement>>,
  arcs: ArcCollection,
) {
  const outside = new Uint8Array(arcs.nn.length);
  const movement = new Map<number, Placement>();
  for (const layer of dataset.layers) {
    if (layer.geometry_type !== 'polyline' && layer.geometry_type !== 'polygon') continue;
    const rows = selected.get(layer);
    const { featureOffsets, partOffsets, arcIds } = layer.shapes;
    for (let row = 0; row < layer.featureIds.length; row++) {
      const delta = rows?.get(row);
      const end = partOffsets[featureOffsets[row + 1]];
      for (let i = partOffsets[featureOffsets[row]]; i < end; i++) {
        const arc = arcIndex(arcIds[i]);
        if (!delta) {
          outside[arc] = 1;
          continue;
        }
        const existing = movement.get(arc);
        if (existing && existing.key !== delta.key)
          throw new RangeError('One arc cannot have two selection transforms');
        movement.set(arc, delta);
      }
    }
  }
  return { outside, movement };
}

function transformArcs(
  dataset: VectorDataset,
  arcs: ArcCollection,
  selected: Map<DataLayer, Map<number, Placement>>,
  signal?: AbortSignal,
) {
  const { outside, movement } = markOwners(dataset, selected, arcs);
  if (!movement.size) return;
  const index = createNodeIndex(dataset);
  const duplicates = new Map<number, number>();
  let topology = false;
  let vertices = arcs.xx.length;
  for (const [arc, delta] of movement) {
    signal?.throwIfAborted();
    if (outside[arc]) {
      const id = arcs.nn.length + duplicates.size;
      if (id > 0x7fffffff) throw new RangeError('Signed arc capacity exceeded');
      duplicates.set(arc, id);
      vertices = checkedOffset(vertices + arcs.nn[arc]);
      topology = true;
    }
    for (let end = arc * 2; end <= arc * 2 + 1; end++) {
      index.forEachEndpoint(end, (member) => {
        const adjacent = movement.get(Math.floor(member / 2));
        if (!adjacent || adjacent.key !== delta.key) topology = true;
      });
    }
  }
  const nn = new Uint32Array(arcs.nn.length + duplicates.size);
  nn.set(arcs.nn);
  const xx = new Float64Array(vertices);
  const yy = new Float64Array(vertices);
  xx.set(arcs.xx);
  yy.set(arcs.yy);
  let cursor = arcs.xx.length;
  for (const [arc, { transform }] of movement) {
    signal?.throwIfAborted();
    const duplicate = duplicates.get(arc);
    const first = arcs.ii[arc];
    const last = first + arcs.nn[arc];
    let target = duplicate === undefined ? first : cursor;
    if (duplicate !== undefined) {
      nn[duplicate] = arcs.nn[arc];
      cursor += arcs.nn[arc];
    }
    for (let i = first; i < last; i++) {
      const [x, y] = transform.project(arcs.xx[i], arcs.yy[i]);
      if (
        i > first &&
        xx[target - 1] === x &&
        yy[target - 1] === y &&
        (arcs.xx[i] !== arcs.xx[i - 1] || arcs.yy[i] !== arcs.yy[i - 1])
      )
        throw new RangeError('Selection transform collapsed a path segment');
      xx[target] = x;
      yy[target++] = y;
    }
  }
  const output = createArcCollection(nn, xx, yy);
  const layers = dataset.layers.map((layer) => redirect(layer, selected.get(layer), duplicates));
  const updated = createNodeIndex({ ...dataset, arcs: output, layers });
  for (const arc of movement.keys()) {
    const next = duplicates.get(arc) ?? arc;
    for (let e = next * 2; e <= next * 2 + 1; e++) {
      const old = arcs.ii[arc] + (e % 2 ? arcs.nn[arc] - 1 : 0);
      const vertex = output.ii[next] + (e % 2 ? output.nn[next] - 1 : 0);
      if (output.xx[vertex] === arcs.xx[old] && output.yy[vertex] === arcs.yy[old]) continue;
      updated.forEachEndpoint(e, (member) => {
        const other = Math.floor(member / 2);
        if (outside[other])
          throw new RangeError('An independent transform cannot join an unselected node');
      });
    }
  }
  return { arcs: output, layers, topology };
}

function redirect(
  layer: DataLayer,
  rows: Map<number, Placement> | undefined,
  duplicates?: Map<number, number>,
): DataLayer {
  if (!rows?.size) return layer;
  if (layer.geometry_type === 'point') {
    const { featureOffsets } = layer.shapes;
    const xx = layer.shapes.xx.slice();
    const yy = layer.shapes.yy.slice();
    for (const [row, { transform }] of rows) {
      for (let i = featureOffsets[row]; i < featureOffsets[row + 1]; i++) {
        [xx[i], yy[i]] = transform.project(xx[i], yy[i]);
      }
    }
    return { ...layer, shapes: { featureOffsets, xx, yy } };
  }
  if (!duplicates?.size || !layer.shapes) return layer;
  const { featureOffsets, partOffsets, arcIds } = layer.shapes;
  const ids = arcIds.slice();
  for (const row of rows.keys()) {
    const end = partOffsets[featureOffsets[row + 1]];
    for (let i = partOffsets[featureOffsets[row]]; i < end; i++) {
      const id = arcIds[i];
      const copy = duplicates.get(arcIndex(id));
      if (copy !== undefined) ids[i] = id < 0 ? ~copy : copy;
    }
  }
  return { ...layer, shapes: { ...layer.shapes, arcIds: ids } };
}

export function transformFeatures(
  dataset: VectorDataset,
  batch: readonly SelectionChange[],
  signal?: AbortSignal,
): FeatureOutcome {
  const selected = new Map<DataLayer, Map<number, Placement>>();
  const affected: FeatureRef[] = [];
  for (const change of batch) {
    signal?.throwIfAborted();
    const { target, ids } = change;
    const action = placement(change);
    if (!Array.isArray(ids)) throw new TypeError('Expected an array of selected feature ids');
    const match = dataset.layers.filter(
      (layer) => layer.sourceId === target.sourceId && layer.id === target.dataLayerId,
    );
    if (match.length !== 1 || !ids.length) throw new RangeError('Missing selection target');
    const layer = match[0];
    if (!layer.shapes) throw new RangeError('No table geometry to transform');
    const wanted = new Set<FeatureId>(ids);
    if (wanted.size !== ids.length) throw new RangeError('Duplicate selection target');
    const rows = selected.get(layer) ?? new Map<number, Placement>();
    for (let row = 0; row < layer.featureIds.length; row++) {
      const id = layer.featureIds[row];
      if (!wanted.delete(id)) continue;
      if (!action || layer.shapes.featureOffsets[row] === layer.shapes.featureOffsets[row + 1])
        continue;
      if (layer.geometry_type === 'point') {
        const { xx, yy, featureOffsets } = layer.shapes;
        let changed = false;
        for (let i = featureOffsets[row]; i < featureOffsets[row + 1]; i++) {
          const [x, y] = action.transform.project(xx[i], yy[i]);
          if (x !== xx[i] || y !== yy[i]) {
            changed = true;
            break;
          }
        }
        if (!changed) continue;
      }
      rows.set(row, action);
      affected.push({ ...target, featureId: id });
    }
    if (rows.size) selected.set(layer, rows);
    if (wanted.size) throw new RangeError('Missing selected feature');
  }
  if (!affected.length) return { dataset, added: [], changed: [], affected };
  const paths = dataset.arcs ? transformArcs(dataset, dataset.arcs, selected, signal) : undefined;
  const layers =
    paths?.layers ?? dataset.layers.map((layer) => redirect(layer, selected.get(layer)));
  const draft = { ...dataset, layers };
  if (paths) draft.arcs = paths.arcs;
  const changed: ChangeKind[] = paths?.topology ? ['geometry', 'topology'] : ['geometry'];
  validateVectorDataset(draft);
  signal?.throwIfAborted();
  return { dataset: draft, affected, changed, added: [] };
}
