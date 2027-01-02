import type { FeatureRef, SnapshotRef } from '../../domain/data/references';
import type { Change, ChangeSet } from '../../domain/edit/changes';
import { featureGeometry } from '../data/geojson';
import type { CatalogState, DatasetState } from '../workspace/catalog';
import { snapshotRef } from '../workspace/catalog';
import { arcIndex } from '../../domain/data/arcs';

export interface PendingChanges {
  request: ChangeSet;
  preconditions: string[];
  compensation: Change[];
}

type Update = Extract<Change, { type: 'attribute.update' }>;

function invalid(reason: string): never {
  throw new RangeError(reason);
}

function sealed(value: unknown): string {
  const ancestors = new Set<object>();
  const visit = (item: unknown): unknown => {
    if (
      item === null ||
      typeof item === 'boolean' ||
      typeof item === 'string' ||
      (typeof item === 'number' && Number.isFinite(item))
    )
      return item;
    if (typeof item !== 'object' || ancestors.has(item))
      return invalid('Expected detached finite collaboration values');
    ancestors.add(item);
    try {
      if (Array.isArray(item)) return item.map((child: unknown) => visit(child));
      if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null)
        invalid('Expected plain record data');
      const entries = Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return Object.fromEntries(entries.map(([key, child]) => [key, visit(child)]));
    } finally {
      ancestors.delete(item);
    }
  };
  return JSON.stringify(visit(value));
}

function validateRef(ref: FeatureRef): void {
  if (
    typeof ref.sourceId !== 'string' ||
    typeof ref.dataLayerId !== 'string' ||
    (typeof ref.featureId !== 'string' && !Number.isSafeInteger(ref.featureId))
  )
    invalid('Invalid replicated feature reference');
}

function inspectFields(change: Update, record: Record<string, unknown>, seen: Set<string>) {
  const fields = [...Object.keys(change.set), ...(change.unset ?? [])];
  if (!fields.length) invalid('Empty field operation');
  const restore: Array<[string, unknown]> = [];
  const absent: string[] = [];
  const reads = [];
  for (const field of fields) {
    if (typeof field !== 'string' || !field) invalid('Expected a field name');
    const key = sealed([
      change.target.sourceId,
      change.target.dataLayerId,
      change.target.featureId,
      field,
    ]);
    if (seen.has(key)) invalid('A transaction cannot write a field twice');
    seen.add(key);
    if (Object.hasOwn(record, field)) {
      restore.push([field, record[field]]);
      reads.push([field, true, record[field]]);
    } else {
      absent.push(field);
      reads.push([field, false]);
    }
  }
  const reverse: Update = {
    type: 'attribute.update',
    target: change.target,
    set: Object.fromEntries(restore),
    unset: absent,
  };
  return { reverse, reads };
}

function endpointPosition(
  slot: DatasetState,
  change: Extract<Change, { type: 'vertex.move' | 'node.move' }>,
): [number, number] {
  const target = change.target;
  if ('feature' in target) return invalid('Expected path address');
  const arcs = slot.dataset.arcs;
  if (!arcs) invalid('Missing topology');
  const index = 'arcId' in target ? arcIndex(target.arcId) : Math.floor(target.endpointId / 2);
  const offset =
    'offset' in target ? target.offset : target.endpointId % 2 === 0 ? 0 : arcs.nn[index] - 1;
  if (
    !Number.isInteger(index) ||
    index < 0 ||
    index >= arcs.nn.length ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset >= arcs.nn[index]
  )
    invalid('Invalid topology position');
  return [arcs.xx[arcs.ii[index] + offset], arcs.yy[arcs.ii[index] + offset]];
}

function prepareGeometry(
  state: CatalogState,
  change: Extract<Change, { type: 'vertex.move' | 'node.move' }>,
  remote: boolean,
) {
  const target = change.target;
  if (change.type === 'vertex.move' && 'feature' in target) {
    const { dataset, layer, row } = state.layers.row(target.feature);
    const slot = state.datasets.get(dataset.id);
    if (
      !slot ||
      layer.geometry_type !== 'point' ||
      target.snapshot.datasetId !== slot.datasetId ||
      (!remote && target.snapshot.generation !== slot.generation) ||
      target.geometryRevision !== slot.geometryRevision
    )
      invalid('Stale point baseline');
    const first = layer.shapes.featureOffsets[row];
    const index = first + target.pointIndex;
    if (
      !Number.isSafeInteger(target.pointIndex) ||
      index < first ||
      index >= layer.shapes.featureOffsets[row + 1]
    )
      invalid('Invalid point offset');
    const coordinate: [number, number] = [layer.shapes.xx[index], layer.shapes.yy[index]];
    const rebound = { ...change, target: { ...target, snapshot: snapshotRef(slot) } };
    return { slot, request: rebound, reverse: { ...rebound, coordinate }, coordinate };
  }
  if ('feature' in target) invalid('Invalid address');
  const slot = state.datasets.get(target.datasetId);
  if (
    !slot ||
    target.topologyRevision !== slot.topologyRevision ||
    (!remote && target.generation !== slot.generation)
  )
    invalid('Stale topology baseline');
  const coordinate = endpointPosition(slot, change);
  if (change.type === 'node.move') {
    const request = { ...change, target: { ...change.target, generation: slot.generation } };
    return { slot, request, reverse: { ...request, coordinate }, coordinate };
  }
  if (!('arcId' in target)) invalid('Invalid vertex location');
  const request = { ...change, target: { ...target, generation: slot.generation } };
  return { slot, request, reverse: { ...request, coordinate }, coordinate };
}

export function prepareChanges(
  state: CatalogState,
  changes: readonly Change[],
  remote: boolean,
): PendingChanges {
  if (!changes.length) invalid('Missing ordered changes');
  const base = new Map<string, SnapshotRef>();
  const preconditions: string[] = [];
  const compensation: Change[] = [];
  const requests: Change[] = [];
  const seen = new Set<string>();
  const datasets = new Set<string>();
  const geometryOwners = new Set<string>();
  for (const change of changes) {
    let slot: DatasetState | undefined;
    let witness: unknown;
    switch (change.type) {
      case 'attribute.update':
      case 'feature.delete':
      case 'feature.replace': {
        validateRef(change.target);
        const { dataset, layer, row } = state.layers.row(change.target);
        slot = state.datasets.get(dataset.id);
        if (!slot) invalid('Data owner unavailable');
        const record = layer.data?.getRecordAt(row) ?? {};
        if (change.type === 'attribute.update') {
          const result = inspectFields(change, record, seen);
          compensation.push(result.reverse);
          witness = [change.target, result.reads];
        } else {
          geometryOwners.add(dataset.id);
          const geometry = featureGeometry(layer, row, dataset.arcs);
          if (change.type === 'feature.replace') compensation.push({ ...change, geometry });
          witness = [change.target, slot.geometryRevision, geometry, record];
        }
        requests.push(change);
        break;
      }
      case 'vertex.move':
      case 'node.move': {
        const prepared = prepareGeometry(state, change, remote);
        slot = prepared.slot;
        geometryOwners.add(slot.datasetId);
        requests.push(prepared.request);
        compensation.push(prepared.reverse);
        witness = [prepared.coordinate, slot.geometryRevision];
        break;
      }
      case 'attribute.column':
      case 'field.add':
      case 'field.remove':
      case 'field.rename':
      case 'layer.delete':
      case 'layer.rename':
      case 'feature.insert':
      case 'feature.rotate':
      case 'feature.scale':
      case 'feature.translate':
      case 'feature.reorder':
      case 'vertex.insert':
      case 'vertex.delete':
      case 'dataset.replace':
        throw new RangeError(
          'Replicated changes must address stable features or topology references',
        );
      default:
        throw new TypeError('Unknown collaboration change');
    }
    datasets.add(slot.datasetId);
    base.set(slot.datasetId, snapshotRef(slot));
    preconditions.push(sealed([slot.datasetId, slot.topologyRevision, witness]));
  }
  if (geometryOwners.size && datasets.size !== 1)
    invalid('Cross-dataset geometry requires a shared asset exchange');
  if (geometryOwners.size && changes.length !== 1)
    invalid('Geometry operations require an independent topology baseline');
  return {
    request: { base: [...base.values()], changes: requests },
    preconditions,
    compensation: compensation.reverse(),
  };
}

export function encodeCollaborationValue(value: unknown): string {
  return sealed(value);
}
