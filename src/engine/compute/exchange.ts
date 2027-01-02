import type { VectorDataset, DataLayer, FeatureId, GeometryType } from '../../domain/data/dataset';
import { validateVectorDataset } from '../../domain/data/validate';
import { createDataTable } from '../../domain/data/table';
import { createArcCollection } from '../../domain/data/arcs';

export type DatasetHeader = Omit<VectorDataset, 'layers' | 'arcs'>;
type NativeColumn = Float64Array | Uint32Array | Int32Array;
export interface LayerHeader extends Omit<DataLayer, 'shapes' | 'data' | 'featureIds'> {
  count: number;
  attributes: boolean;
  idEncoding: 'uint32' | 'float64' | 'values';
  geometry_type: GeometryType;
}

/** Directed references index the common arc dictionary. Offsets in each message start at zero. */
export type DatasetFrame =
  | {
      kind: 'header';
      version: 1;
      snapshot: string;
      dataset: DatasetHeader;
      layers: LayerHeader[];
      byteOrder: 'LE';
      arcCount: number;
      thresholds: boolean;
    }
  | {
      kind: 'arcs';
      first: number;
      nn: Uint32Array;
      xx: Float64Array;
      yy: Float64Array;
      zz?: Float64Array;
    }
  | {
      kind: 'features';
      layerId: string;
      first: number;
      ids: FeatureId[] | Uint32Array | Float64Array;
      records?: Record<string, unknown>[];
      shapes: DataLayer['shapes'];
    }
  | { kind: 'complete'; snapshot: string };

export interface BatchOptions {
  snapshot: string;
  limit: number;
  signal?: AbortSignal;
}

/** Arc zz contains thresholds. An extra ordinate on XY shapes has no such meaning. */
function requireXY(shapes: DataLayer['shapes']) {
  if (shapes && ('zz' in shapes || 'mm' in shapes || 'z' in shapes || 'm' in shapes))
    throw new TypeError('Unsupported ordinate on XY shape columns');
}

function shapeColumns(layer: DataLayer, start: number, end: number) {
  if (layer.geometry_type === 'table') return null;
  const { featureOffsets } = layer.shapes;
  const first = featureOffsets[start];
  const last = featureOffsets[end];
  const offsets = featureOffsets.slice(start, end + 1);
  for (let i = 0; i < offsets.length; i++) offsets[i] -= first;
  if (layer.geometry_type === 'point')
    return {
      featureOffsets: offsets,
      xx: layer.shapes.xx.slice(first, last),
      yy: layer.shapes.yy.slice(first, last),
    };
  const { partOffsets, arcIds } = layer.shapes;
  const parts = partOffsets.slice(first, last + 1);
  for (let i = 0; i < parts.length; i++) parts[i] -= partOffsets[first];
  return {
    featureOffsets: offsets,
    partOffsets: parts,
    arcIds: arcIds.slice(partOffsets[first], partOffsets[last]),
  };
}

function checkOptions({ snapshot, limit, signal }: BatchOptions) {
  signal?.throwIfAborted();
  if (!snapshot || !Number.isSafeInteger(limit) || limit <= 0)
    throw new RangeError('Expected a snapshot and positive batch size');
}

/** Pull one batch at a time. All typed views are independent of committed buffers. */
export function* datasetFrames(
  dataset: VectorDataset,
  options: BatchOptions,
): Generator<DatasetFrame> {
  checkOptions(options);
  if (new Uint8Array(Uint16Array.of(1).buffer)[0] !== 1)
    throw new Error('Expected a little endian sender');
  validateVectorDataset(dataset);
  for (const layer of dataset.layers) requireXY(layer.shapes);
  const { layers, arcs, ...header } = dataset;
  const { limit, snapshot, signal } = options;
  const definitions: LayerHeader[] = layers.map(
    ({ data, shapes: _, featureIds, ...properties }) => ({
      ...properties,
      attributes: !!data,
      count: featureIds.length,
      idEncoding:
        featureIds instanceof Uint32Array
          ? 'uint32'
          : featureIds instanceof Float64Array
            ? 'float64'
            : 'values',
    }),
  );
  yield structuredClone({
    kind: 'header',
    version: 1,
    snapshot,
    dataset: header,
    layers: definitions,
    byteOrder: 'LE',
    arcCount: arcs?.nn.length ?? 0,
    thresholds: !!arcs?.zz,
  } as const);
  if (arcs) {
    for (let first = 0; first < arcs.nn.length; first += limit) {
      signal?.throwIfAborted();
      const end = Math.min(arcs.nn.length, first + limit);
      const left = arcs.ii[first];
      const right = arcs.ii[end] ?? arcs.xx.length;
      yield {
        kind: 'arcs',
        first,
        nn: arcs.nn.slice(first, end),
        xx: arcs.xx.slice(left, right),
        yy: arcs.yy.slice(left, right),
        zz: arcs.zz?.slice(left, right),
      };
    }
  }
  for (const layer of layers) {
    for (let first = 0; first < layer.featureIds.length; first += limit) {
      signal?.throwIfAborted();
      const end = Math.min(first + limit, layer.featureIds.length);
      const ids = layer.featureIds.slice(first, end);
      yield {
        kind: 'features',
        first,
        layerId: layer.id,
        ids,
        records: structuredClone(layer.data?.getRecords().slice(first, end)),
        shapes: shapeColumns(layer, first, end),
      };
    }
  }
  signal?.throwIfAborted();
  yield { kind: 'complete', snapshot };
}

function concatenate<T extends NativeColumn>(
  type: new (size: number) => T,
  columns: T[],
  offset = false,
): T {
  let length = offset ? 1 : 0;
  for (const column of columns) {
    if (!(column instanceof type)) throw new Error('Unexpected column type');
    length += column.length - (offset ? 1 : 0);
    if (length > 0xffffffff) throw new RangeError('Column length overflow');
  }
  const result = new type(length);
  let cursor = offset ? 1 : 0;
  let base = 0;
  for (const column of columns) {
    if (!offset) {
      result.set(column, cursor);
      cursor += column.length;
      continue;
    }
    if (column[0] !== 0) throw new Error('Invalid relative offset base');
    for (let i = 1; i < column.length; i++) {
      if (column[i] < column[i - 1] || base + column[i] > 0xffffffff)
        throw new Error('Invalid relative offset');
      result[cursor++] = base + column[i];
    }
    base = result[cursor - 1];
  }
  return result;
}

type FeatureFrame = Extract<DatasetFrame, { kind: 'features' }>;
type ArcFrame = Extract<DatasetFrame, { kind: 'arcs' }>;

function decodeIds(encoding: LayerHeader['idEncoding'], batches: FeatureFrame[]) {
  if (encoding === 'values') {
    const ids: FeatureId[] = [];
    for (const batch of batches) {
      if (!Array.isArray(batch.ids)) throw new Error('Unexpected feature ID column');
      for (const id of batch.ids) ids.push(id);
    }
    return ids;
  }
  if (encoding !== 'uint32' && encoding !== 'float64')
    throw new Error('Invalid feature ID encoding');
  const type = encoding === 'uint32' ? Uint32Array : Float64Array;
  return concatenate<Uint32Array | Float64Array>(
    type,
    batches.map(({ ids }) => {
      if (Array.isArray(ids)) throw new Error('Expected a numeric feature ID column');
      return ids;
    }),
  );
}

function decodeLayer(header: LayerHeader, batches: FeatureFrame[]): DataLayer {
  const { count, attributes, idEncoding, ...identity } = header;
  let received = 0;
  const records: Record<string, unknown>[] = [];
  for (const batch of batches) {
    requireXY(batch.shapes);
    if (
      batch.first !== received ||
      !batch.ids.length ||
      attributes !== (batch.records !== undefined) ||
      (batch.records && batch.records.length !== batch.ids.length)
    )
      throw new Error('Incomplete feature batch');
    received += batch.ids.length;
    if (batch.records) for (const row of batch.records) records.push(row);
    if (batch.shapes && batch.shapes.featureOffsets.length !== batch.ids.length + 1)
      throw new Error('Misaligned shapes');
  }
  if (count !== received) throw new Error('Incomplete layer');
  const base = {
    ...structuredClone(identity),
    featureIds: decodeIds(idEncoding, batches),
    data: attributes ? createDataTable(structuredClone(records)) : undefined,
  };
  const columns = batches.map((b) => b.shapes);
  if (identity.geometry_type === 'table') {
    if (columns.some((c) => c !== null)) throw new Error('Unexpected table geometry');
    return { ...base, geometry_type: 'table', shapes: null };
  }
  const featureOffsets = concatenate(
    Uint32Array,
    columns.map((s) => s!.featureOffsets),
    true,
  );
  if (identity.geometry_type === 'point') {
    const points = columns.map((s) => {
      if (
        !s ||
        !('xx' in s) ||
        s.xx.length !== s.yy.length ||
        s.featureOffsets[s.featureOffsets.length - 1] !== s.xx.length
      )
        throw new Error('Invalid point batch');
      return s;
    });
    return {
      ...base,
      geometry_type: 'point',
      shapes: {
        featureOffsets,
        xx: concatenate(
          Float64Array,
          points.map((s) => s.xx),
        ),
        yy: concatenate(
          Float64Array,
          points.map((s) => s.yy),
        ),
      },
    };
  }
  const paths = columns.map((s) => {
    if (
      !s ||
      !('arcIds' in s) ||
      s.featureOffsets[s.featureOffsets.length - 1] !== s.partOffsets.length - 1 ||
      s.partOffsets[s.partOffsets.length - 1] !== s.arcIds.length
    )
      throw new Error('Invalid path batch');
    return s;
  });
  return {
    ...base,
    geometry_type: identity.geometry_type,
    shapes: {
      featureOffsets,
      partOffsets: concatenate(
        Uint32Array,
        paths.map((s) => s.partOffsets),
        true,
      ),
      arcIds: concatenate(
        Int32Array,
        paths.map((s) => s.arcIds),
      ),
    },
  };
}

/** Only a complete detached stream can become an authoritative dataset. */
export function decodeDataset(frames: readonly DatasetFrame[], snapshot: string): VectorDataset {
  const header = frames[0];
  const footer = frames[frames.length - 1];
  if (
    header?.kind !== 'header' ||
    header.version !== 1 ||
    header.byteOrder !== 'LE' ||
    header.snapshot !== snapshot ||
    footer?.kind !== 'complete' ||
    footer.snapshot !== snapshot
  )
    throw new Error('Missing matching full-resolution snapshot');
  if (new Uint8Array(Uint16Array.of(1).buffer)[0] !== 1)
    throw new Error('Expected little endian input');
  const layers = new Map(header.layers.map((layer) => [layer.id, [] as FeatureFrame[]]));
  const arcs: ArcFrame[] = [];
  let count = 0;
  for (const frame of frames.slice(1, -1)) {
    if (frame.kind === 'features') {
      const target = layers.get(frame.layerId);
      if (!target) throw new Error('Unknown native layer');
      target.push(frame);
    } else if (frame.kind === 'arcs') {
      if (
        frame.first !== count ||
        frame.nn.length === 0 ||
        frame.xx.length !== frame.yy.length ||
        frame.nn.reduce((total, n) => total + n, 0) !== frame.xx.length ||
        header.thresholds !== (frame.zz !== undefined) ||
        (frame.zz && frame.zz.length !== frame.xx.length)
      )
        throw new Error('Invalid arc batch');
      count += frame.nn.length;
      arcs.push(frame);
    } else throw new Error('Unexpected control message');
  }
  if (count !== header.arcCount) throw new Error('Incomplete shared arc dictionary');
  const dataset: VectorDataset = {
    ...structuredClone(header.dataset),
    layers: header.layers.map((layer) => decodeLayer(layer, layers.get(layer.id)!)),
    arcs: count
      ? createArcCollection(
          concatenate(
            Uint32Array,
            arcs.map((a) => a.nn),
          ),
          concatenate(
            Float64Array,
            arcs.map((a) => a.xx),
          ),
          concatenate(
            Float64Array,
            arcs.map((a) => a.yy),
          ),
          header.thresholds
            ? concatenate(
                Float64Array,
                arcs.map((a) => a.zz!),
              )
            : undefined,
        )
      : undefined,
  };
  validateVectorDataset(dataset);
  return dataset;
}

/** A projection has no geometry semantics and cannot be decoded as a full replacement. */
export function* projectFields(
  layer: DataLayer,
  fields: readonly string[],
  options: BatchOptions,
  selection?: ReadonlySet<FeatureId>,
) {
  checkOptions(options);
  const names = new Set(layer.fields?.map((f) => f.name) ?? layer.data?.getFields());
  const columns = Object.freeze([...fields]);
  if (columns.some((name) => !names.has(name))) throw new Error('Unknown projected field');
  const empty: Record<string, unknown> = Object.fromEntries(
    columns.map((name) => [name, undefined]),
  );
  let rows: Record<string, unknown>[] = [];
  let ids: FeatureId[] = [];
  for (let i = 0; i < layer.featureIds.length; i++) {
    options.signal?.throwIfAborted();
    const id = layer.featureIds[i]!;
    if (selection && !selection.has(id)) continue;
    const row = layer.data?.getRecordAt(i);
    const projected = { ...empty };
    let needsClone = false;
    for (const field of columns) {
      if (!row || !Object.hasOwn(row, field)) continue;
      const value = row[field];
      projected[field] = value;
      if (
        (typeof value === 'object' && value !== null) ||
        typeof value === 'function' ||
        typeof value === 'symbol'
      )
        needsClone = true;
    }
    rows.push(needsClone ? structuredClone(projected) : projected);
    ids.push(id);
    if (rows.length === options.limit) {
      yield {
        kind: 'attributes',
        layerId: layer.id,
        snapshot: options.snapshot,
        columns,
        ids,
        rows,
      } as const;
      rows = [];
      ids = [];
    }
  }
  if (ids.length)
    yield {
      kind: 'attributes',
      layerId: layer.id,
      snapshot: options.snapshot,
      columns,
      ids,
      rows,
    } as const;
}
