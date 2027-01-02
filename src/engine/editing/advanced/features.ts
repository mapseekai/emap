import { transformFeatures, isTransform, type SelectionChange } from './translate';
import type { DataAdapters } from '../../../domain/data/adapters';
import type {
  VectorDataset,
  DataLayer,
  FeatureId,
  FeatureIdVector,
  PointShapes,
  PathShapes,
} from '../../../domain/data/dataset';
import { allocateFeatureIds } from '../../../domain/data/identity';
import { createDataTable, inferFields } from '../../../domain/data/table';
import { checkedOffset, validateVectorDataset } from '../../../domain/data/validate';
import type { FeatureRef } from '../../../domain/data/references';
import type { Change, ChangeKind } from '../../../domain/edit/changes';
import {
  buildVectorDataset,
  featureGeometry,
  stageGeoJSON,
  type StagedVector,
} from '../../data/vector';

type RowChange = Extract<
  Change,
  { type: 'feature.insert' | 'feature.delete' | 'feature.replace' | 'feature.reorder' }
>;

export type FeatureChange = RowChange | SelectionChange;

export interface FeatureOutcome {
  dataset: VectorDataset;
  affected: FeatureRef[];
  added: FeatureRef[];
  changed: ChangeKind[];
}

interface FeatureRecord {
  original: number;
  geometry?: object | null;
  properties?: Record<string, unknown>;
}

function fieldsForInsert(
  layer: DataLayer,
  properties: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const result: Record<string, unknown> = structuredClone(properties);
  if (layer.fields) {
    const names = new Set(layer.fields.map((field) => field.name));
    for (const key of Object.keys(result))
      if (!names.has(key)) throw new RangeError(`Unregistered field: ${key}`);
    for (const field of layer.fields) {
      if (!Object.hasOwn(result, field.name) && field.defaultValue !== undefined)
        Object.defineProperty(result, field.name, {
          value: structuredClone(field.defaultValue),
          enumerable: true,
          writable: true,
          configurable: true,
        });
    }
  }
  return result;
}

export function copyRows(
  layer: DataLayer,
  ids: FeatureId[],
  records: Map<FeatureId, FeatureRecord>,
  base: DataLayer,
): DataLayer {
  const columns = layer.shapes;
  if (!columns) return { ...base, geometry_type: 'table', shapes: null };
  const featureOffsets = new Uint32Array(ids.length + 1);
  const intervals: Array<[number, number]> = [];
  for (let i = 0; i < ids.length; i++) {
    const record = records.get(ids[i]);
    if (!record) throw new RangeError('Stale feature identity');
    const start =
      record.original < 0 || record.geometry === null ? 0 : columns.featureOffsets[record.original];
    const end =
      record.original < 0 || record.geometry === null
        ? 0
        : columns.featureOffsets[record.original + 1];
    intervals.push([start, end]);
    featureOffsets[i + 1] = checkedOffset(featureOffsets[i] + end - start);
  }
  const count = featureOffsets[ids.length];
  if (layer.geometry_type === 'point') {
    const shapes: PointShapes = {
      featureOffsets,
      xx: new Float64Array(count),
      yy: new Float64Array(count),
    };
    let point = 0;
    for (const [start, end] of intervals) {
      shapes.xx.set(layer.shapes.xx.subarray(start, end), point);
      shapes.yy.set(layer.shapes.yy.subarray(start, end), point);
      point += end - start;
    }
    return { ...base, geometry_type: 'point', shapes };
  }
  const { partOffsets, arcIds } = layer.shapes;
  const offsets = new Uint32Array(count + 1);
  let part = 0;
  for (const [start, end] of intervals) {
    for (let i = start; i < end; i++) {
      offsets[part + 1] = checkedOffset(offsets[part] + partOffsets[i + 1] - partOffsets[i]);
      part++;
    }
  }
  const idsOut = new Int32Array(offsets[count]);
  let cursor = 0;
  for (const [start, end] of intervals) {
    idsOut.set(arcIds.subarray(partOffsets[start], partOffsets[end]), cursor);
    cursor += partOffsets[end] - partOffsets[start];
  }
  const shapes: PathShapes = { featureOffsets, partOffsets: offsets, arcIds: idsOut };
  return { ...base, geometry_type: layer.geometry_type, shapes };
}

function sameGeometry(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((item, index) => sameGeometry(item, b[index]));
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return (
    'type' in a &&
    'type' in b &&
    a.type === b.type &&
    'coordinates' in a &&
    'coordinates' in b &&
    sameGeometry(a.coordinates, b.coordinates)
  );
}

function toRows(ids: FeatureIdVector): Map<FeatureId, FeatureRecord> {
  const rows = new Map<FeatureId, FeatureRecord>();
  for (let row = 0; row < ids.length; row++) rows.set(ids[row], { original: row });
  return rows;
}

function reorderRows(rows: Map<FeatureId, FeatureRecord>, ids: readonly FeatureId[]) {
  if (rows.size !== ids.length) throw new RangeError('Incomplete reorder request');
  const result = new Map<FeatureId, FeatureRecord>();
  for (const id of ids) {
    const existing = rows.get(id);
    if (!existing || result.has(id)) throw new RangeError('Unknown or duplicate reorder key');
    result.set(id, existing);
  }
  return result;
}

function stageChanges(
  dataset: VectorDataset,
  layer: DataLayer,
  changes: RowChange[],
  impact: Set<ChangeKind>,
  affected: FeatureRef[],
  added: FeatureRef[],
  signal?: AbortSignal,
): StagedVector | undefined {
  let rows = toRows(layer.featureIds);
  const owner = { sourceId: layer.sourceId, dataLayerId: layer.id };
  const draft = { ...layer };
  const count = changes.filter((change) => change.type === 'feature.insert').length;
  const allocated = allocateFeatureIds(draft, count);
  let next = 0;
  const touched = new Set<FeatureId>();
  const inserted = new Set<FeatureId>();
  const properties = layer.data?.getRecords();
  for (const change of changes) {
    signal?.throwIfAborted();
    switch (change.type) {
      case 'feature.reorder':
        rows = reorderRows(rows, change.ids);
        break;
      case 'feature.insert': {
        const id = allocated[next++];
        const geometry = structuredClone(change.geometry);
        if (layer.geometry_type === 'table' && geometry !== null)
          throw new TypeError('Cannot attach geometry to a table');
        rows.set(id, {
          original: -1,
          geometry,
          properties: fieldsForInsert(layer, change.properties ?? {}),
        });
        inserted.add(id);
        touched.add(id);
        break;
      }
      case 'feature.replace':
      case 'feature.delete': {
        const id = change.target.featureId;
        const record = rows.get(id);
        if (!record) throw new RangeError('Missing feature');
        if (change.type === 'feature.delete') rows.delete(id);
        else {
          if (layer.geometry_type === 'table' && change.geometry !== null)
            throw new TypeError('Cannot attach geometry to a table');
          record.geometry = structuredClone(change.geometry);
        }
        touched.add(id);
        break;
      }
      default:
        throw new TypeError('Expected structural feature change');
    }
  }
  const ids = [...rows.keys()];
  const changedOrder =
    ids.length !== layer.featureIds.length ||
    ids.some((id, index) => id !== layer.featureIds[index]);
  let geometryChanged = false;
  let rowsChanged = false;
  for (const featureId of touched) {
    const record = rows.get(featureId);
    if (inserted.has(featureId) && !record) continue;
    if (!record || record.original < 0) {
      rowsChanged = true;
      if (layer.geometry_type !== 'table') geometryChanged = true;
    } else if (
      !sameGeometry(record.geometry, featureGeometry(layer, record.original, dataset.arcs))
    )
      geometryChanged = true;
    else continue;
    const ref = { ...owner, featureId };
    affected.push(ref);
    if (inserted.has(featureId)) added.push(ref);
  }
  if (!geometryChanged && !changedOrder) return undefined;
  if (changedOrder) {
    impact.add('rows');
    for (let i = 0; i < ids.length; i++)
      if (ids[i] !== layer.featureIds[i] && !touched.has(ids[i]))
        affected.push({ ...owner, featureId: ids[i] });
  }
  if (rowsChanged && layer.data) impact.add('attributes');
  if (geometryChanged) impact.add('geometry');
  const records: Record<string, unknown>[] = [];
  const features = [];
  const replace =
    geometryChanged || [...rows.values()].some((record) => record.geometry !== undefined);
  for (const [id, record] of rows) {
    const propertiesAtRow = record.properties ?? properties?.[record.original] ?? {};
    records.push(propertiesAtRow);
    if (replace) {
      const geometry =
        record.geometry === undefined
          ? featureGeometry(layer, record.original, dataset.arcs)
          : record.geometry;
      features.push({ type: 'Feature', id, properties: propertiesAtRow, geometry });
    }
  }
  draft.featureIds = ids;
  if (layer.data || records.some((row) => Object.keys(row).length)) {
    draft.data = createDataTable(records);
    draft.fields = layer.fields ?? inferFields(records);
  }
  if (!replace) return { layers: [copyRows(layer, ids, rows, draft)], arcs: dataset.arcs };
  const staged = stageGeoJSON(
    { type: 'FeatureCollection', features },
    {
      sourceId: layer.sourceId,
      layerId: layer.id,
      name: layer.name,
      geometryType: layer.geometry_type,
      fields: draft.fields,
      metadata: draft.metadata,
    },
  );
  staged.layers[0] = { ...staged.layers[0], fields: draft.fields, data: draft.data };
  return staged;
}

export async function applyFeatureChanges(
  dataset: VectorDataset,
  changes: readonly FeatureChange[],
  signal?: AbortSignal,
  adapters?: DataAdapters,
): Promise<FeatureOutcome> {
  signal?.throwIfAborted();
  const affected: FeatureRef[] = [];
  const added: FeatureRef[] = [];
  const impact = new Set<ChangeKind>();
  if (changes.some(isTransform)) {
    let current = dataset;
    let i = 0;
    while (i < changes.length) {
      const transforms: SelectionChange[] = [];
      const structural: RowChange[] = [];
      const moving = isTransform(changes[i]);
      const selected = new Map<string, Set<FeatureId>>();
      while (i < changes.length && isTransform(changes[i]) === moving) {
        const change = changes[i];
        if (isTransform(change)) {
          if (changes.length > 1) {
            const id = change.target.dataLayerId;
            const ids = selected.get(id);
            if (ids && change.ids.some((key) => ids.has(key))) break;
            if (ids) for (const key of change.ids) ids.add(key);
            else selected.set(id, new Set(change.ids));
          }
          transforms.push(change);
        } else structural.push(change);
        i++;
      }
      const result = moving
        ? transformFeatures(current, transforms, signal)
        : await applyFeatureChanges(current, structural, signal, adapters);
      current = result.dataset;
      for (const ref of result.added) added.push(ref);
      for (const ref of result.affected) affected.push(ref);
      for (const kind of result.changed) impact.add(kind);
    }
    return { dataset: current, changed: [...impact], added, affected };
  }
  const byId = new Map(dataset.layers.map((layer) => [layer.id, layer]));
  const groups = new Map<DataLayer, RowChange[]>();
  for (const change of changes) {
    if (isTransform(change)) throw new TypeError('Unexpected selection transform');
    const layer = byId.get(change.target.dataLayerId);
    if (!layer || layer.sourceId !== change.target.sourceId)
      throw new RangeError('Invalid structural change scope');
    let group = groups.get(layer);
    if (!group) {
      group = [];
      groups.set(layer, group);
    }
    group.push(change);
  }
  const replacements = new Map<DataLayer, StagedVector>();
  const paths: StagedVector[] = [];
  for (const [layer, batch] of groups) {
    const staged = stageChanges(dataset, layer, batch, impact, affected, added, signal);
    if (!staged) continue;
    replacements.set(layer, staged);
    if (
      (layer.geometry_type === 'polyline' || layer.geometry_type === 'polygon') &&
      staged.arcs !== dataset.arcs
    )
      paths.push(staged);
  }
  if (!replacements.size) return { dataset, affected: [], added: [], changed: [] };
  let result: VectorDataset = {
    ...dataset,
    layers: dataset.layers.map((layer) => replacements.get(layer)?.layers[0] ?? layer),
  };
  if (paths.length) {
    const newPaths = paths.some((item) => item.arcs !== undefined);
    const originalLayers = result.layers.filter(
      (layer) => !paths.some((item) => item.layers[0] === layer),
    );
    if (newPaths) {
      const rebuilt = await buildVectorDataset({
        adapters,
        id: dataset.id,
        name: dataset.name,
        info: dataset.info,
        signal,
        staged: [{ layers: originalLayers, arcs: dataset.arcs }, ...paths],
      });
      const rebuiltLayers = new Map(rebuilt.layers.map((layer) => [layer.id, layer]));
      result = {
        ...rebuilt,
        layers: result.layers.map((layer) => rebuiltLayers.get(layer.id) ?? layer),
      };
    } else if (
      !originalLayers.some(
        (layer) =>
          (layer.geometry_type === 'polyline' || layer.geometry_type === 'polygon') &&
          layer.shapes.arcIds.length,
      )
    )
      delete result.arcs;
    impact.add('topology');
  }
  signal?.throwIfAborted();
  validateVectorDataset(result);
  return { dataset: result, affected, added, changed: [...impact] };
}
