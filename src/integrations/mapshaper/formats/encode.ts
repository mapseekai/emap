import { bindLayerFields } from '../../../domain/source/layer-fields';
import type { LayerFieldDefinition } from '../../../shared/types/mapshaper-types';
import mapshaper from '../vendor-esm';
import type { VectorDataset } from '../../../domain/data/dataset';
import { toMapshaperDataset } from '../topology/native';

import type { MapshaperDataset } from '../../../shared/types/mapshaper-types';
import { identityTag, identityMetadata, identityStorage } from './identity';

interface PackApi {
  exportDatasetsToPack(
    datasets: MapshaperDataset[],
    options: { compact: boolean },
  ): Promise<{ datasets: { layers: { data: unknown; emapIdField?: string }[] }[] }>;
}

async function encodeSession(dataset: MapshaperDataset) {
  const raw = dataset.layers.map((layer) => layer.data?.getRecords?.());
  for (const layer of dataset.layers) delete layer.data;
  const packer = mapshaper.internal as PackApi;
  const session = await packer.exportDatasetsToPack([dataset], { compact: false });
  for (const [i, layer] of session.datasets[0].layers.entries()) {
    layer.data = raw[i] ?? null;
    layer.emapIdField = identityTag(dataset.layers[i]);
  }
  return [{ filename: 'dataset.msx', content: new Uint8Array(mapshaper.internal.pack(session)) }];
}

export function encodeFileContent(content: string | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof content === 'string') return new TextEncoder().encode(content);
  return content instanceof Uint8Array ? content : new Uint8Array(content);
}

export async function prepareCodecExport(
  dataset: VectorDataset,
  format = 'arrow',
): Promise<MapshaperDataset> {
  const native = toMapshaperDataset(dataset);
  const crs = dataset.info.crs;
  // Binary and tabular codecs have no common Feature.id slot. Use an extra typed column
  // on the private export copy and leave business fields (including id and FID) untouched.
  const storage = identityStorage(format);
  if (storage) {
    const flatgeobuf = storage === 'flatgeobuf';
    const columns = dataset.layers.map((layer, i) => {
      const fields = new Set(layer.fields?.map((field) => field.name));
      for (const record of native.layers[i].data?.getRecords?.() ?? [])
        for (const key of Object.keys(record)) fields.add(key);
      return fields;
    });
    // One declaration covers all TopoJSON objects, including duplicate or numeric layer names.
    const names = new Set<string>();
    for (const fields of columns) for (const name of fields) names.add(name.toUpperCase());
    let column = 'EMAP_ID';
    for (let suffix = 1; names.has(column); suffix++) column = 'EMAP_ID' + suffix;
    if (storage === 'shapefile' && column.length > 10)
      throw new RangeError('No exchange identity column is available');
    const dbf = storage === 'shapefile' ? new TextEncoder() : undefined;
    for (const [i, layer] of dataset.layers.entries()) {
      const records: Record<string, unknown>[] =
        native.layers[i].data?.getRecords?.() ??
        Array.from({ length: layer.featureIds.length }, () => ({}));
      const fields = columns[i];
      // The vendor's FlatGeobuf writer infers type from the first value. JSON null
      // keeps a late column typed without inventing a business value in row zero.
      const jsonNull = { toJSON: () => null };
      for (let row = 0; row < records.length; row++) {
        const record = records[row];
        const fid = flatgeobuf && Object.hasOwn(record, 'FID');
        const first = flatgeobuf && row === 0;
        if (flatgeobuf || storage === 'msx') {
          for (const name of fields) {
            const value = Object.hasOwn(record, name) ? record[name] : undefined;
            if (value === undefined || (first && value === null))
              Object.defineProperty(record, name, {
                value: first ? jsonNull : null,
                enumerable: true,
                configurable: true,
                writable: true,
              });
          }
        }
        const id = layer.featureIds[row];
        let value: string;
        if (flatgeobuf) {
          const payload: unknown[] = [column, id];
          if (fid) payload.push(record.FID);
          value = '@emap:2:' + JSON.stringify(payload);
        } else if (dbf) {
          value = '@emap:2:' + JSON.stringify([column, id]);
          if (dbf.encode(value).length > 254)
            throw new RangeError('Feature ID exceeds DBF field capacity');
        } else {
          value = '@emap:1:' + JSON.stringify([id]);
        }
        record[column] = value;
      }
      native.layers[i].data = new mapshaper.internal.DataTable(records);
      if (dbf && layer.fields?.length) {
        const fields: LayerFieldDefinition[] = layer.fields.map(({ name, type }) => ({
          name,
          type:
            type === 'boolean'
              ? 'boolean'
              : ['int16', 'int32', 'int64', 'float32', 'float64', 'decimal'].includes(type)
                ? 'number'
                : 'string',
        }));
        const declared = new Set(fields.map((field) => field.name));
        for (const name of columns[i])
          if (!declared.has(name)) fields.push({ name, type: 'string' });
        if (records.length) fields.push({ name: column, type: 'string' });
        native.layers[i].fields = fields;
        bindLayerFields(native.layers[i]);
      }
      if (storage === 'msx' || storage === 'topojson') {
        Object.assign(native.layers[i], { emapIdField: column });
      } else if (storage === 'arrow') {
        const metadata = new Map<string, Readonly<Record<string, string>>>();
        for (const field of layer.fields ?? [])
          if (field.metadata) metadata.set(field.name, field.metadata);
        metadata.set(column, identityMetadata);
        native.layers[i].fieldMetadata = metadata;
      }
    }
  }
  native.info = { input_files: dataset.info.input_files };
  if (crs?.type === 'wkt1' || crs?.type === 'esri-wkt' || crs?.type === 'wkt2')
    native.info.prj = crs.coordinateSystem;
  if (crs?.type === 'epsg') {
    const { EPSG_PROJ4_TABLE } = await import('../../../domain/geo/epsg-proj4-data');
    const { lookupEpsgTsv } = await import('../../../domain/geo/epsg-table');
    const definition =
      crs.coordinateSystem === 'EPSG:3857'
        ? '+proj=merc +a=6378137 +b=6378137 +lat_ts=0 +lon_0=0 +k=1 +x_0=0 +y_0=0 +units=m +nadgrids=@null +no_defs'
        : lookupEpsgTsv(EPSG_PROJ4_TABLE, crs.coordinateSystem.slice(5));
    if (definition) {
      const { wkt1FromProj4 } = await import('../adapter');
      const wkt = wkt1FromProj4(definition);
      if (wkt)
        native.info.prj = wkt.replace(
          /\]$/u,
          ',AUTHORITY["EPSG","' + crs.coordinateSystem.slice(5) + '"]]',
        );
    }
  }
  if (native.info.prj) native.info.wkt1 = native.info.prj;
  if (crs?.type === 'epsg') {
    Object.assign(native.info, {
      flatgeobuf_crs: { org: 'EPSG', code: Number(crs.coordinateSystem.slice(5)) },
    });
  }
  if (crs?.type === 'projjson') native.info.crs_string = JSON.stringify(crs.coordinateSystem);
  else if (crs?.type === 'unknown') native.info.crs_unknown = true;
  else if (crs && !native.info.prj) native.info.crs_string = crs.coordinateSystem;
  return native;
}

export async function encodeVendorFiles(dataset: VectorDataset, format: string, encoding?: string) {
  if (format === 'fgb') format = 'flatgeobuf';
  const native = await prepareCodecExport(dataset, format);
  if (format === 'flatgeobuf' && dataset.info.crs && dataset.info.crs.type !== 'epsg')
    throw new TypeError('FlatGeobuf requires a declared EPSG code');
  if (format === 'shapefile' && dataset.info.crs && !native.info?.wkt1)
    throw new TypeError('Shapefile export requires a WKT projection');
  if (format === 'geoarrow' || format === 'arrow' || format === 'feather') {
    const { exportGeoArrow } = await import('../../arrow/geoarrow-io');
    return dataset.layers.map((layer, index) => ({
      name: `${layer.name}.arrow`,
      content: exportGeoArrow(native, { layer: index }),
    }));
  }
  if (format === 'geoparquet' || format === 'parquet') {
    const { exportGeoParquet } = await import('../../arrow/geoparquet-io');
    const output = [];
    for (const [index, layer] of dataset.layers.entries()) {
      output.push({
        name: `${layer.name}.parquet`,
        content: await exportGeoParquet(native, { layer: index }),
      });
    }
    return output;
  }
  const files =
    format === 'msx'
      ? await encodeSession(native)
      : mapshaper.internal.exportFileContent(native, {
          format: format === 'csv' || format === 'tsv' ? 'dsv' : format,
          delimiter: format === 'tsv' ? '\t' : ',',
          no_quantization: true,
          encoding,
        });
  if (format === 'topojson') {
    const crs = dataset.info.crs;
    for (const file of files) {
      const value: unknown = JSON.parse(new TextDecoder().decode(encodeFileContent(file.content)));
      if (!value || typeof value !== 'object' || !('type' in value) || value.type !== 'Topology')
        throw new Error('Invalid TopoJSON output');
      Object.assign(value, { emapIdField: identityTag(native.layers[0]) });
      if (crs)
        Object.assign(value, {
          crs:
            crs.type === 'unknown'
              ? null
              : { type: 'name', properties: { name: crs.coordinateSystem } },
        });
      file.content = JSON.stringify(value);
    }
  }
  if (!files.length) throw new Error('Empty file export');
  return files.map(({ filename, content }) => ({
    name: filename,
    content: encodeFileContent(content),
  }));
}
