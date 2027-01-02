import { arcIndex } from '../../domain/data/arcs';
import type { ArcCollection, DataLayer, FeatureId, VectorDataset } from '../../domain/data/dataset';
import type { FeatureRef } from '../../domain/data/references';
import type { ChangeKind } from '../../domain/edit/changes';
import type { SpatialChanges } from '../query/spatial/dataset-index';
import type { DatasetWrite } from '../workspace/catalog';
import { LayerRegistry } from '../workspace/layers';
import { sameColumn, sameValue } from '../../domain/data/values';
import { AttributeEdits } from './attributes';
import { VertexEdits } from './vertices';

function sameRows(a: DataLayer, b: DataLayer) {
  if (a.data === b.data) return true;
  const left = a.data?.getRecords(),
    right = b.data?.getRecords();
  if (!left || !right) return !(left ?? right)?.some((row) => Object.keys(row).length);
  return left.length === right.length && left.every((row, i) => sameValue(row, right[i]));
}

function sameArc(a: ArcCollection, b: ArcCollection, id: number) {
  if (a.nn[id] !== b.nn[id]) return false;
  const end = a.ii[id] + a.nn[id];
  for (let i = a.ii[id], j = b.ii[id]; i < end; i++, j++)
    if (a.xx[i] !== b.xx[j] || a.yy[i] !== b.yy[j]) return false;
  return true;
}

function rowChanged(before: DataLayer, after: DataLayer, row: number, arcs: ReadonlySet<number>) {
  if (after.geometry_type === 'point' && before.geometry_type === 'point') {
    const { featureOffsets, xx, yy } = after.shapes;
    if (featureOffsets !== before.shapes.featureOffsets) return true;
    for (let i = featureOffsets[row]; i < featureOffsets[row + 1]; i++)
      if (xx[i] !== before.shapes.xx[i] || yy[i] !== before.shapes.yy[i]) return true;
    return false;
  }
  if (after.geometry_type !== 'polyline' && after.geometry_type !== 'polygon') return true;
  if (before.shapes !== after.shapes) return true;
  const { featureOffsets, partOffsets, arcIds } = after.shapes;
  const end = partOffsets[featureOffsets[row + 1]];
  for (let i = partOffsets[featureOffsets[row]]; i < end; i++)
    if (arcs.has(arcIndex(arcIds[i]))) return true;
  return false;
}

export class EditBuffer {
  dataset: VectorDataset;
  readonly attributes = new AttributeEdits();
  readonly changes = new Set<ChangeKind>();
  readonly layers = new Map<string, Set<ChangeKind>>();
  readonly arcs = new Set<number>();
  readonly rows = new Map<string, Set<number>>();
  readonly replacedPoints = new Map<string, Set<FeatureId>>();
  readonly restored = new Map<string, Set<FeatureId>>();
  readonly vertices: VertexEdits;
  full = false;
  replace = false;
  #writes = 0;
  #structural = false;
  #completeOwners = true;

  constructor(
    private readonly base: VectorDataset,
    copy: (...columns: Float64Array[]) => Float64Array[],
  ) {
    this.vertices = new VertexEdits(copy);
    this.dataset = base;
  }

  finishVertices() {
    const result = this.vertices.finish(this.dataset);
    if (!result) return;
    this.dataset = result.dataset;
    this.record(result.layers, ['topology']);
  }

  record(
    layers: Iterable<string>,
    changes: readonly ChangeKind[],
    spatial?: SpatialChanges,
    count = 1,
  ) {
    this.#writes += count;
    for (const kind of changes) this.changes.add(kind);
    for (const layerId of layers) {
      let local = this.layers.get(layerId);
      if (!local) this.layers.set(layerId, (local = new Set()));
      for (const kind of changes) local.add(kind);
    }
    // Interior resizes repack coordinates but preserve arc IDs, owners and row addresses.
    if (changes.includes('rows') || (changes.includes('topology') && changes.includes('geometry')))
      this.#structural = true;
    if (changes.includes('topology') || changes.includes('rows')) this.full = true;
    if (changes.includes('geometry') && !spatial?.rows) this.#completeOwners = false;
    for (const id of spatial?.arcs ?? []) this.arcs.add(id);
    for (const [id, rows] of spatial?.rows ?? []) for (const row of rows) this.touch(id, row);
  }

  private touch(id: string, row: number) {
    let changed = this.rows.get(id);
    if (!changed) this.rows.set(id, (changed = new Set()));
    changed.add(row);
  }

  moved(features: readonly FeatureRef[]) {
    if (this.#structural) return;
    const registry = new LayerRegistry([this.dataset]);
    for (const ref of features) {
      const { row, layer } = registry.row(ref);
      this.touch(layer.id, row);
      if (layer.geometry_type !== 'polyline' && layer.geometry_type !== 'polygon') continue;
      const { featureOffsets, partOffsets, arcIds } = layer.shapes;
      const end = partOffsets[featureOffsets[row + 1]];
      for (let i = partOffsets[featureOffsets[row]]; i < end; i++)
        this.arcs.add(arcIndex(arcIds[i]));
    }
  }

  private reconcile() {
    const before = new Map(this.base.layers.map((layer) => [layer.id, layer]));
    const previous = this.base.arcs,
      arcs = this.dataset.arcs;
    if (!this.#structural && previous && arcs)
      for (const id of this.arcs) if (sameArc(previous, arcs, id)) this.arcs.delete(id);
    const sameArcs =
      previous === arcs ||
      (this.#structural
        ? !!(
            previous &&
            arcs &&
            sameColumn(previous.nn, arcs.nn) &&
            sameColumn(previous.xx, arcs.xx) &&
            sameColumn(previous.yy, arcs.yy)
          )
        : this.arcs.size === 0);
    const layers = this.dataset.layers.map((layer) => {
      const kinds = this.layers.get(layer.id);
      const original = before.get(layer.id);
      if (!kinds || !original) return layer;
      if (kinds.has('metadata') && original.name === layer.name) kinds.delete('metadata');
      if (kinds.has('rows') && sameColumn(original.featureIds, layer.featureIds))
        kinds.delete('rows');
      if (kinds.has('schema') && sameValue(original.fields ?? [], layer.fields ?? []))
        kinds.delete('schema');
      if (kinds.has('attributes') && !kinds.has('schema') && sameRows(original, layer))
        kinds.delete('attributes');
      const rows = this.rows.get(layer.id);
      if (!this.#structural && rows && kinds.has('geometry')) {
        for (const row of rows) {
          if (rowChanged(original, layer, row, this.arcs)) continue;
          rows.delete(row);
          if (
            kinds.has('attributes') &&
            !sameValue(original.data?.getRecordAt(row) ?? {}, layer.data?.getRecordAt(row) ?? {})
          )
            continue;
          let restored = this.restored.get(layer.id);
          if (!restored) this.restored.set(layer.id, (restored = new Set()));
          restored.add(layer.featureIds[row]);
        }
        if (!rows.size) {
          kinds.delete('geometry');
          kinds.delete('topology');
          this.rows.delete(layer.id);
        }
      }
      if (
        kinds.has('geometry') &&
        (sameArcs || layer.geometry_type === 'point' || layer.geometry_type === 'table') &&
        sameValue(original.shapes, layer.shapes)
      ) {
        kinds.delete('geometry');
        kinds.delete('topology');
      }
      if (kinds.size) return layer;
      this.layers.delete(layer.id);
      this.rows.delete(layer.id);
      return original;
    });
    this.changes.clear();
    for (const kinds of this.layers.values()) for (const kind of kinds) this.changes.add(kind);
    this.full = this.#structural || this.changes.has('topology');
    this.dataset = { ...this.dataset, layers, arcs: sameArcs ? previous : arcs };
  }

  write(): DatasetWrite | undefined {
    if (this.#writes > 1 && !this.replace) this.reconcile();
    if (!this.changes.size) return;
    const spatial = this.full
      ? undefined
      : {
          arcs: [...this.arcs],
          completeOwners: this.#completeOwners,
          rows: new Map([...this.rows].map(([id, rows]) => [id, [...rows]])),
        };
    return {
      dataset: this.dataset,
      replace: this.replace,
      changed: [...this.changes],
      layers: new Map([...this.layers].map(([id, kinds]) => [id, [...kinds]])),
      spatial,
    };
  }
}
