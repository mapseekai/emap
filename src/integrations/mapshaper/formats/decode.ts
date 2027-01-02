import { importedFeatureIds } from '../../../domain/data/identity';
import { parseCRSMetadata } from '../../../domain/geo/crs/crs';
import { validateVectorDataset } from '../../../domain/data/validate';
import type { VectorDataset } from '../../../domain/data/dataset';
import type { DataLayer, DataLayerBase, FeatureId } from '../../../domain/data/dataset';
import { createArcCollection } from '../../../domain/data/arcs';
import { createDataTable, inferFields } from '../../../domain/data/table';
import { unpackSession } from '../adapter';
import { packPaths } from '../topology/native';
import { checkedOffset } from '../../../domain/data/validate';
import { normalizePointShape } from '../../../domain/source/layer-utils';
import type { MapshaperDataset, MapshaperLayer } from '../../../shared/types/mapshaper-types';
import { isPathLayer, isPointLayer } from '../../../shared/types/mapshaper-types';
import type { GeoPackageMetadata } from '../../geopackage/types';
import mapshaper from '../vendor-esm';
import { exchangeIds } from './identity';

interface FileEntry {
  filename: string;
  content: string | Uint8Array;
}
interface FileReaderApi {
  importContentAsync(
    input: Record<string, { filename: string; content: unknown }>,
    options: Record<string, unknown>,
  ): Promise<MapshaperDataset | MapshaperDataset[]>;
}

function convertLayer(layer: MapshaperLayer, base: DataLayerBase): DataLayer {
  const count = base.featureIds.length;
  if (isPathLayer(layer))
    return { ...base, geometry_type: layer.geometry_type, shapes: packPaths(layer, count) };
  if (isPointLayer(layer)) {
    const featureOffsets = new Uint32Array(count + 1);
    const xs: number[] = [];
    const ys: number[] = [];
    for (let row = 0; row < count; row++) {
      for (const point of normalizePointShape(layer.shapes?.[row])) {
        if (point.length !== 2) throw new RangeError('Only XY coordinates are supported');
        xs.push(point[0]);
        ys.push(point[1]);
      }
      featureOffsets[row + 1] = checkedOffset(xs.length);
    }
    return {
      ...base,
      geometry_type: 'point',
      shapes: { featureOffsets, xx: Float64Array.from(xs), yy: Float64Array.from(ys) },
    };
  }
  return { ...base, geometry_type: 'table', shapes: null };
}

function primaryKeyFields(
  input: MapshaperDataset & { info?: { geopackage?: GeoPackageMetadata } },
) {
  const metadata = input.info?.geopackage;
  if (!metadata) return;
  const keys = new Map<string, string>();
  for (const table of metadata.tables) {
    const primary = table.columns.filter((column) => column.primary > 0);
    if (primary.length === 1) {
      for (const layer of table.outputLayers) keys.set(layer, primary[0].name);
    }
  }
  return keys;
}

export function fromMapshaperDataset(
  input: MapshaperDataset,
  options: { sourceId: string; layerId: string; name: string; idField?: string; format?: string },
) {
  const layers: DataLayer[] = [];
  const keys = primaryKeyFields(input);
  for (const layer of input.layers) {
    // The DBF reader discards its header on materialization, including names for zero rows.
    const emptyFields = layer.data?.size?.() === 0 ? layer.data.getFields?.() : undefined;
    const records = layer.data?.getRecords?.();
    const size = layer.shapes?.length ?? layer.data?.size?.() ?? records?.length ?? 0;
    if (records && records.length !== size) throw new RangeError('Shape and record counts differ');
    const rows = records?.map((record) => ({ ...record }));
    const featureIds: FeatureId[] = [];
    const generatedId = importedFeatureIds();
    const idField = options.idField ?? (layer.name ? keys?.get(layer.name) : undefined);
    const identity = rows && options.format ? exchangeIds(rows, options.format, layer) : undefined;
    for (let row = 0; row < size; row++) {
      const record = rows?.[row];
      const payload = identity?.values[row];
      if (record && identity && payload) {
        if (idField !== identity.field) delete record[identity.field];
        if (identity.flatgeobuf) {
          if (payload.length === 2) record.FID = payload[1];
          else delete record.FID;
        }
      }
      const id: unknown =
        idField !== undefined ? record?.[idField] : (payload?.[0] ?? generatedId(row));
      if (typeof id !== 'string' && (typeof id !== 'number' || !Number.isSafeInteger(id)))
        throw new RangeError('Invalid feature primary key');
      featureIds.push(id);
    }
    const base: DataLayerBase = {
      sourceId: options.sourceId,
      id: layers.length ? `${options.layerId}:${layers.length}` : options.layerId,
      name: layer.name || options.name,
      layout: 'XY',
      featureIds,
    };
    if (rows) {
      base.data = createDataTable(rows);
      base.fields = inferFields(rows);
      if (!size)
        base.fields = (emptyFields ?? layer.data?.getFields?.() ?? []).map((name) => ({
          name,
          type: 'unknown',
        }));
      if (layer.fieldMetadata)
        for (const field of base.fields) {
          const metadata = layer.fieldMetadata.get(field.name);
          if (metadata) field.metadata = { ...metadata };
        }
    }
    layers.push(convertLayer(layer, base));
  }
  const raw = input.arcs?.getVertexData?.();
  if (input.arcs && !raw) throw new Error('Missing full-resolution path columns');
  if (raw) return { layers, arcs: createArcCollection(new Uint32Array(raw.nn), raw.xx, raw.yy) };
  return { layers };
}

export function finishCodecImport(
  input: MapshaperDataset,
  format: string,
  options: { sourceId?: string; layerId?: string; idField?: string },
): VectorDataset {
  const id = options.sourceId ?? crypto.randomUUID();
  const name = input.layers[0]?.name || format;
  const staged = fromMapshaperDataset(input, {
    format,
    sourceId: id,
    layerId: options.layerId ?? id + '-layer',
    name,
    idField: options.idField,
  });
  const info = input.info;
  const crs = parseCRSMetadata({
    crs_string: info?.crs_string,
    crs_unknown: info?.crs_unknown,
    prj: info?.prj,
  });
  const dataset: VectorDataset = {
    kind: 'vector',
    id,
    name,
    ...staged,
    info: { format, crs },
  };
  validateVectorDataset(dataset);
  return dataset;
}

export async function readVendorFiles(
  files: ReadonlyMap<string, FileEntry>,
  format: string,
  encoding?: string,
): Promise<MapshaperDataset[]> {
  const first = files.values().next().value;
  if (!first) throw new Error('Missing file');
  if (format === 'msx') {
    if (typeof first.content === 'string') throw new TypeError('Expected packed data');
    return (await unpackSession(first.content)).datasets;
  }
  const importer = mapshaper.internal as typeof mapshaper.internal & FileReaderApi;
  const opts: Record<string, unknown> = { no_topology: true };
  if (encoding) opts.encoding = encoding;
  const input: Record<string, { filename: string; content: unknown }> = Object.fromEntries(files);
  let declaration: unknown;
  if (format === 'topojson' || format === 'json') {
    const topology: unknown = JSON.parse(
      typeof first.content === 'string' ? first.content : new TextDecoder().decode(first.content),
    );
    if (topology && typeof topology === 'object' && 'emapIdField' in topology)
      declaration = topology.emapIdField;
    // Give the importer the parsed object to avoid parsing the topology twice.
    input.json = { ...first, content: topology };
  }
  const result = await importer.importContentAsync(input, opts);
  const datasets = Array.isArray(result) ? result : [result];
  if (typeof declaration === 'string')
    for (const dataset of datasets)
      for (const layer of dataset.layers) Object.assign(layer, { emapIdField: declaration });
  return datasets;
}
