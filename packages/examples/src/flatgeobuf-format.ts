import { geojson } from 'flatgeobuf';
import type { FeatureCollection } from 'geojson';

/** Retain the FGB header CRS outside GeoJSON until the workspace stages the import. */
export async function readFlatGeobuf(file: File) {
  let crsCode: number | undefined;
  const features = [];
  const content = new Uint8Array(await file.arrayBuffer());
  for await (const feature of geojson.deserialize(content, {
    headerMetaFn(header) {
      crsCode = header.crs?.code;
    },
  })) {
    if (!feature.geometry) throw new Error('FlatGeobuf 示例需要非空几何。');
    features.push({ ...feature, geometry: feature.geometry });
  }
  const data: FeatureCollection = { type: 'FeatureCollection', features };
  return { data, crs: crsCode ? 'EPSG:' + crsCode : undefined };
}

/** Write coordinates in their native CRS, rejecting ambiguous EPSG metadata. */
export function writeFlatGeobuf(data: FeatureCollection, crs?: string) {
  const code = crs?.match(/^EPSG:(\d+)$/i)?.[1];
  if (crs && !code) throw new Error('FlatGeobuf 示例仅支持 EPSG 坐标系。');
  return geojson.serialize(data, code ? Number(code) : undefined);
}
