import { requireSourceRead } from '../workspace/import/availability';
import { arcIndex } from '../../domain/data/arcs';
import type { DataLayer, FeatureId, XY } from '../../domain/data/dataset';
import type {
  FeatureObservation,
  FeaturePage,
  FeaturePageOptions,
  FeatureReadOptions,
  FeatureService,
  QueryService,
  TopologyService,
  VertexInspection,
} from '../../domain/data/queries';
import type {
  ArcRef,
  FeatureRef,
  PointVertexRef,
  SnapshotRef,
  SourceLayerRef,
  TopologyRef,
  VertexRef,
} from '../../domain/data/references';
import { EmapError } from '../../shared/emap-error';
import { incidence } from '../query/spatial/incidence';
import { currentUsage } from '../query/spatial/incidence';
import type { Caller } from '../workspace/access';
import { type Catalog, type DatasetState, snapshotRef } from '../workspace/catalog';
import { overlaps } from '../query/spatial/region';
import { featureBox } from '../query/spatial/columns';
import { rowBounds } from '../workspace/bounds';
import { locateRow } from '../workspace/layers';
import { featureGeometry } from './geojson';

function invalid(message: string): never {
  throw new EmapError('INVALID_INPUT', message);
}
function stale(): never {
  throw new EmapError('STALE_REFERENCE', 'The referenced storage revision has expired');
}

function resolve(catalog: Catalog, caller: Caller, ref: SourceLayerRef, snapshot?: SnapshotRef) {
  requireSourceRead(catalog, caller, ref.sourceId, ref.dataLayerId);
  const state = catalog.state;
  const { layer, dataset } = state.layers.exact(ref.sourceId, ref.dataLayerId);
  const slot = state.datasets.get(dataset.id);
  if (
    !slot ||
    (snapshot &&
      (snapshot.datasetId !== dataset.id ||
        snapshot.generation !== slot.generation ||
        snapshot.revision !== slot.revision))
  )
    stale();
  return { slot, layer };
}

function active(options: FeatureReadOptions) {
  if (options.signal?.aborted) throw new EmapError('CANCELLED', 'Feature read was cancelled');
}

function rowRef(layer: DataLayer, row: number): FeatureRef {
  if (!Number.isSafeInteger(row) || row < 0 || row >= layer.featureIds.length)
    invalid('Invalid snapshot row');
  return { sourceId: layer.sourceId, dataLayerId: layer.id, featureId: layer.featureIds[row] };
}

function observe(
  slot: DatasetState,
  layer: DataLayer,
  row: number,
  options: FeatureReadOptions,
): FeatureObservation {
  const feature = rowRef(layer, row);
  const record = layer.data?.getRecordAt(row);
  let properties: Record<string, unknown> | undefined;
  if (options.fields?.length !== 0) {
    if (record && options.fields) {
      const entries: Array<[string, unknown]> = [];
      for (const name of options.fields)
        if (Object.hasOwn(record, name)) entries.push([name, record[name]]);
      properties = Object.fromEntries(entries);
    } else properties = record;
  }
  return {
    feature,
    row,
    snapshot: snapshotRef(slot),
    ...(properties && { properties: structuredClone(properties) }),
    ...(options.geometry && { geometry: featureGeometry(layer, row, slot.dataset.arcs) }),
  };
}

function pageOf<T>(
  slot: DatasetState,
  layer: DataLayer,
  options: FeaturePageOptions,
  read: (row: number) => T,
  rows?: readonly number[],
): FeaturePage<T> {
  const offset = options.offset ?? 0;
  const limit = options.limit ?? 512;
  const count = rows?.length ?? layer.featureIds.length;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > count ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 65536
  )
    invalid('Expected a bounded feature page');
  const last = Math.min(count, offset + limit);
  const items: T[] = [];
  for (let row = offset; row < last; row++) {
    if ((row & 1023) === 0) active(options);
    items.push(read(rows ? rows[row] : row));
  }
  active(options);
  return {
    offset,
    count,
    items,
    snapshot: snapshotRef(slot),
    ...(last < count && { nextOffset: last }),
  };
}

export function bindFeatures(catalog: Catalog, caller: Caller): FeatureService {
  const read = (ref: SourceLayerRef, options: FeatureReadOptions = {}) => {
    active(options);
    return resolve(catalog, caller, ref, options.snapshot);
  };
  const page = (target: SourceLayerRef, options: FeaturePageOptions = {}) => {
    const { slot, layer } = read(target, options);
    return pageOf(slot, layer, options, (row) => observe(slot, layer, row, options));
  };
  async function* batches(target: SourceLayerRef, options: FeaturePageOptions) {
    let current = page(target, options);
    const snapshot = { ...current.snapshot };
    while (true) {
      const next = current.nextOffset;
      yield current;
      if (next === undefined) break;
      current = page(target, { ...options, snapshot, offset: next });
    }
  }
  return {
    snapshot(target) {
      return snapshotRef(read(target).slot);
    },
    describe(target) {
      const { slot, layer } = read(target);
      const revision = slot.layers.get(layer.id);
      if (!revision) stale();
      return {
        ...revision,
        sourceId: layer.sourceId,
        dataLayerId: layer.id,
        name: layer.name,
        count: layer.featureIds.length,
        geometryType: layer.geometry_type,
        fields: structuredClone(layer.fields ?? []),
        snapshot: {
          ...snapshotRef(slot),
          geometryRevision: slot.geometryRevision,
          topologyRevision: slot.topologyRevision,
        },
      };
    },
    ids(target, options = {}) {
      const { slot, layer } = read(target, options);
      return pageOf<FeatureId>(slot, layer, options, (row) => layer.featureIds[row]);
    },
    fromRow(target, row, snapshot) {
      if (!snapshot) stale();
      return rowRef(resolve(catalog, caller, target, snapshot).layer, row);
    },
    get(ref, options = {}) {
      const { slot, layer } = read(ref, options);
      return observe(slot, layer, locateRow(layer.featureIds, ref.featureId), options);
    },
    page,
    batches(target, options = {}) {
      const { sourceId, dataLayerId } = target;
      const { snapshot, fields, signal, offset, limit, geometry } = options;
      return batches(
        { sourceId, dataLayerId },
        {
          snapshot: snapshot && { ...snapshot },
          fields: fields?.slice(),
          signal,
          offset,
          limit,
          geometry,
        },
      );
    },
    bounds(ref, snapshot) {
      const { layer, slot } = resolve(catalog, caller, ref, snapshot);
      return rowBounds(layer, locateRow(layer.featureIds, ref.featureId), slot.dataset.arcs);
    },
  };
}

export function bindQuery(catalog: Catalog, caller: Caller): QueryService {
  return {
    features(target, options) {
      if (!options) invalid('Expected a native query rectangle');
      active(options);
      const { slot, layer } = resolve(catalog, caller, target, options.snapshot);
      if (!layer.shapes) invalid('A spatial query requires a geometry layer');
      const { bounds, relation = 'intersects' } = options;
      if (
        !Array.isArray(bounds) ||
        bounds.length !== 4 ||
        !Array.from(bounds).every(Number.isFinite) ||
        bounds[0] > bounds[2] ||
        bounds[1] > bounds[3] ||
        !['intersects', 'bounds', 'within'].includes(relation)
      )
        invalid('Invalid native bounds or relation');
      const [x1, y1, x2, y2] = bounds;
      const path: XY[] = [
        [x1, y1],
        [x2, y1],
        [x2, y2],
        [x1, y2],
      ];
      const { dataset } = slot;
      const rows = catalog.index(dataset).search(layer, bounds);
      if (relation !== 'bounds') {
        let count = 0;
        const box: [number, number, number, number] = [0, 0, 0, 0];
        for (let i = 0; i < rows.length; i++) {
          if ((i & 1023) === 0) active(options);
          const row = rows[i];
          if (relation === 'within') {
            featureBox(layer, dataset.arcs, row, box);
            if (box[0] >= x1 && box[1] >= y1 && box[2] <= x2 && box[3] <= y2) rows[count++] = row;
          } else if (overlaps(path, layer, dataset.arcs, row)) rows[count++] = row;
        }
        rows.length = count;
      }
      return pageOf(slot, layer, options, (row) => observe(slot, layer, row, options), rows);
    },
  };
}

function address(slot: DatasetState): TopologyRef {
  const { datasetId, generation, topologyRevision } = slot;
  return { datasetId, generation, topologyRevision };
}

function topology(catalog: Catalog, caller: Caller, target: TopologyRef) {
  caller.checkpoint();
  const slot = catalog.state.datasets.get(target.datasetId);
  if (
    !slot ||
    slot.generation !== target.generation ||
    slot.topologyRevision !== target.topologyRevision
  )
    stale();
  const arcs = slot.dataset.arcs;
  if (!arcs) invalid('Dataset has no paths');
  return { slot, arcs };
}

function arcAccess(catalog: Catalog, caller: Caller, ref: ArcRef) {
  const { slot, arcs } = topology(catalog, caller, ref);
  const index = arcIndex(ref.arcId);
  if (index >= arcs.nn.length || arcs.nn[index] < 2) invalid('Unknown directed arc');
  const owners: FeatureRef[] = [];
  catalog.index(slot.dataset);
  currentUsage(slot.dataset).forEachFeature(index, (layer, row) => {
    requireSourceRead(catalog, caller, layer.sourceId);
    owners.push(rowRef(layer, row));
  });
  if (!owners.length) invalid('Unreferenced arc');
  return { arcs, index, owners };
}

function inspectPoint(catalog: Catalog, caller: Caller, ref: PointVertexRef): VertexInspection {
  const { slot, layer } = resolve(catalog, caller, ref.feature, ref.snapshot);
  if (slot.geometryRevision !== ref.geometryRevision) stale();
  if (layer.geometry_type !== 'point') invalid('Expected point geometry');
  const row = locateRow(layer.featureIds, ref.feature.featureId);
  const { xx, yy, featureOffsets } = layer.shapes;
  const index = featureOffsets[row] + ref.pointIndex;
  if (
    !Number.isSafeInteger(ref.pointIndex) ||
    ref.pointIndex < 0 ||
    index >= featureOffsets[row + 1]
  )
    invalid('Invalid point index');
  const feature = rowRef(layer, row);
  return {
    coordinate: [xx[index], yy[index]],
    owners: [feature],
    vertices: [
      {
        snapshot: snapshotRef(slot),
        feature,
        pointIndex: ref.pointIndex,
        geometryRevision: slot.geometryRevision,
      },
    ],
  };
}

export function bindTopology(catalog: Catalog, caller: Caller): TopologyService {
  return {
    parts(feature, snapshot) {
      const { slot, layer } = resolve(catalog, caller, feature, snapshot);
      if (layer.geometry_type !== 'polygon' && layer.geometry_type !== 'polyline') return [];
      const row = locateRow(layer.featureIds, feature.featureId);
      const { featureOffsets, partOffsets, arcIds } = layer.shapes;
      const output: ArcRef[][] = [];
      const generation = address(slot);
      for (let part = featureOffsets[row]; part < featureOffsets[row + 1]; part++) {
        const values: ArcRef[] = [];
        for (let i = partOffsets[part]; i < partOffsets[part + 1]; i++)
          values.push({ ...generation, arcId: arcIds[i] });
        output.push(values);
      }
      return output;
    },
    vertex(ref, offset) {
      const { arcs, index } = arcAccess(catalog, caller, ref);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= arcs.nn[index])
        invalid('Invalid local vertex');
      return {
        datasetId: ref.datasetId,
        generation: ref.generation,
        topologyRevision: ref.topologyRevision,
        arcId: index,
        offset: ref.arcId < 0 ? arcs.nn[index] - 1 - offset : offset,
      };
    },
    point(ref, pointIndex) {
      const { slot } = resolve(catalog, caller, ref);
      const point = {
        feature: { sourceId: ref.sourceId, dataLayerId: ref.dataLayerId, featureId: ref.featureId },
        snapshot: snapshotRef(slot),
        geometryRevision: slot.geometryRevision,
        pointIndex,
      };
      inspectPoint(catalog, caller, point);
      return point;
    },
    owners(ref) {
      return arcAccess(catalog, caller, ref).owners;
    },
    bounds(ref) {
      const { arcs, index } = arcAccess(catalog, caller, ref);
      const i = index * 4;
      return [arcs.bb[i], arcs.bb[i + 1], arcs.bb[i + 2], arcs.bb[i + 3]];
    },
    inspect(target) {
      if ('feature' in target) return inspectPoint(catalog, caller, target);
      const { slot, arcs } = topology(catalog, caller, target);
      const result = incidence(slot.dataset, target);
      for (const ref of result.features) requireSourceRead(catalog, caller, ref.sourceId);
      const vertices: VertexRef[] = [];
      let coordinate: XY | undefined;
      let node;
      const generation = address(slot);
      for (const [arcId, indices] of result.vertices) {
        const start = arcs.ii[arcId];
        for (const vertex of indices) {
          const offset = vertex - start;
          vertices.push({ ...generation, arcId, offset });
          if (!coordinate) coordinate = [arcs.xx[vertex], arcs.yy[vertex]];
          if (!node && (offset === 0 || offset === arcs.nn[arcId] - 1))
            node = { ...generation, endpointId: arcId * 2 + Number(offset !== 0) };
        }
      }
      if (!coordinate) invalid('Missing vertex');
      return { coordinate, owners: result.features, vertices, ...(node && { node }) };
    },
  };
}
