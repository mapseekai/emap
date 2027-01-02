import type { DataLayer, VectorDataset } from '../../domain/data/dataset';
import { sameValue } from '../../domain/data/values';
import { type CRS, equalsCRS } from '../../domain/geo/crs/crs';
import { arcIndex, createArcCollection } from '../../domain/data/arcs';
import type { WriteBundle } from '../../domain/connections/persistence';
import { EmapError } from '../../shared/emap-error';
import { createDataTable, inferFields } from '../data/table';
import { layerToGeoJSON, projectVectorDataset } from '../data/vector';
import type { SourceReaders } from '../workspace/import/decode';

function isolate(dataset: VectorDataset, sourceId: string): VectorDataset {
  const references = new Map<number, number>();
  const layers = dataset.layers
    .filter((layer) => layer.sourceId === sourceId)
    .map((layer) => {
      const { data, ...rest } = layer;
      const copy = structuredClone(rest);
      if (copy.geometry_type === 'polygon' || copy.geometry_type === 'polyline') {
        const { arcIds } = copy.shapes;
        for (let i = 0; i < arcIds.length; i++) {
          const index = arcIndex(arcIds[i]);
          if (!references.has(index)) references.set(index, references.size);
          const mapped = references.get(index);
          if (mapped === undefined) throw new EmapError('INVALID_INPUT', 'Missing arc');
          arcIds[i] = arcIds[i] < 0 ? ~mapped : mapped;
        }
      }
      return {
        ...copy,
        ...(data && { data: createDataTable(structuredClone(data.getRecords())) }),
      };
    });
  const result: VectorDataset = {
    kind: 'vector',
    id: dataset.id,
    name: sourceId,
    layers,
    info: dataset.info.crs ? { crs: structuredClone(dataset.info.crs) } : {},
  };
  if (!references.size) return result;
  const { arcs } = dataset;
  if (!arcs) throw new EmapError('INVALID_INPUT', 'Missing shared arcs');
  const nn = Uint32Array.from(references.keys(), (index) => arcs.nn[index]);
  const size = nn.reduce((sum, n) => sum + n, 0);
  const xx = new Float64Array(size);
  const yy = new Float64Array(size);
  const zz = arcs.zz && new Float64Array(size);
  let offset = 0;
  for (const [index] of references) {
    const start = arcs.ii[index];
    const end = start + arcs.nn[index];
    xx.set(arcs.xx.subarray(start, end), offset);
    yy.set(arcs.yy.subarray(start, end), offset);
    if (zz && arcs.zz) zz.set(arcs.zz.subarray(start, end), offset);
    offset += arcs.nn[index];
  }
  result.arcs = createArcCollection(nn, xx, yy, zz);
  return result;
}

export function isGeoJSONFormat(format?: string) {
  return format === 'geojson' || format === 'json';
}

function checkGeoJSONLayer(layer: DataLayer, idField?: string) {
  if (layer.shapes && !layer.shapes.featureOffsets.at(-1)) {
    throw new EmapError(
      'LOSSY_CONVERSION',
      'GeoJSON would reopen this empty spatial layer as a table',
    );
  }
  const rows = layer.data?.getRecords() ?? [];
  if (
    idField !== undefined &&
    rows.some((row, index) => row[idField] !== layer.featureIds[index])
  ) {
    throw new EmapError(
      'LOSSY_CONVERSION',
      'The bound ID field has changed. Save as a new GeoJSON file to preserve feature IDs.',
    );
  }
  try {
    if (
      sameValue(rows, JSON.parse(JSON.stringify(rows))) &&
      sameValue(layer.fields ?? [], inferFields(rows))
    )
      return;
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof RangeError)) throw error;
  }
  throw new EmapError('LOSSY_CONVERSION', 'GeoJSON cannot preserve these attributes or fields');
}

export async function encodeSource(
  dataset: VectorDataset,
  sourceId: string,
  format: string,
  readers: SourceReaders,
  signal: AbortSignal,
  binding?: { readonly crs?: CRS; readonly idField?: string },
): Promise<WriteBundle['files']> {
  const target = binding?.crs;
  const projected = target && (!dataset.info.crs || !equalsCRS(target, dataset.info.crs));
  if (projected) {
    dataset = await projectVectorDataset(
      isolate(dataset, sourceId),
      target,
      signal,
      readers.adapters,
    );
  }
  if (isGeoJSONFormat(format)) {
    const layers = dataset.layers.filter((layer) => layer.sourceId === sourceId);
    if (binding && layers.length !== 1)
      throw new EmapError('LOSSY_CONVERSION', 'A GeoJSON binding requires exactly one layer');
    return layers.map((layer) => {
      if (binding) checkGeoJSONLayer(layer, binding.idField);
      const body = JSON.stringify(
        layerToGeoJSON(layer, dataset.arcs, dataset.info.crs),
        (_name, value: unknown) => {
          if (
            value instanceof Uint8Array ||
            typeof value === 'bigint' ||
            (typeof value === 'number' && !Number.isFinite(value))
          ) {
            throw new EmapError(
              'LOSSY_CONVERSION',
              'Choose a format that preserves this attribute',
            );
          }
          return value;
        },
      );
      return {
        name: `${encodeURIComponent(layer.id)}.geojson`,
        content: new TextEncoder().encode(body),
      };
    });
  }
  if (!readers.write) throw new EmapError('CAPABILITY_UNAVAILABLE', 'No vector encoder registered');
  const files = await readers.write(projected ? dataset : isolate(dataset, sourceId), {
    format,
    signal,
  });
  if (!files.length) throw new EmapError('LOSSY_CONVERSION', 'The encoder produced no files');
  return files;
}
