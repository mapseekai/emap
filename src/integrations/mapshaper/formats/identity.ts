import type { FeatureId } from '../../../domain/data/dataset';
import type { MapshaperLayer } from '../../../shared/types/mapshaper-types';

export function identityStorage(format: string) {
  switch (format) {
    case 'msx':
    case 'topojson':
    case 'shapefile':
      return format;
    case 'flatgeobuf':
    case 'fgb':
      return 'flatgeobuf';
    case 'arrow':
    case 'geoarrow':
    case 'feather':
    case 'geoparquet':
    case 'parquet':
      return 'arrow';
    default:
      return undefined;
  }
}

export const identityMetadata = { 'emap:role': 'feature-id/v1' };

export function identityTag(layer: MapshaperLayer) {
  if ('emapIdField' in layer && typeof layer.emapIdField === 'string') return layer.emapIdField;
  return undefined;
}

type Identity = [FeatureId, unknown?];

function parseColumn(
  rows: Record<string, unknown>[],
  field: string,
  storage: NonNullable<ReturnType<typeof identityStorage>>,
) {
  const flatgeobuf = storage === 'flatgeobuf';
  const bound = storage === 'shapefile' || flatgeobuf;
  const index = bound ? 1 : 0;
  const prefix = bound ? '@emap:2:' : '@emap:1:';
  const values: Identity[] = [];
  const ids = new Set<FeatureId>();
  for (const row of rows) {
    const raw = row[field];
    if (typeof raw !== 'string' || !raw.startsWith(prefix)) return;
    let value: unknown;
    try {
      value = JSON.parse(raw.slice(prefix.length));
    } catch {
      return;
    }
    if (!Array.isArray(value) || prefix + JSON.stringify(value) !== raw) return;
    if (bound && value[0] !== field) return;
    if (value.length !== index + 1 && !(flatgeobuf && value.length === 3)) return;
    const id: unknown = value[index];
    if (typeof id !== 'string' && (typeof id !== 'number' || !Number.isSafeInteger(id))) return;
    if (ids.has(id)) return;
    ids.add(id);
    values.push(value.length === 3 ? [id, value[2]] : [id]);
  }
  return { field, values, flatgeobuf };
}

export function exchangeIds(
  rows: Record<string, unknown>[],
  format: string,
  layer: MapshaperLayer,
) {
  const storage = identityStorage(format);
  if (!storage || !rows.length) return;
  let candidates: string[];
  if (storage === 'shapefile' || storage === 'flatgeobuf') {
    // The vendor exposes no custom field metadata here. Only a unique, fully
    // validated, column-bound envelope can declare ownership of a column.
    candidates = Object.keys(rows[0]);
  } else if (storage === 'topojson' || storage === 'msx') {
    const field = identityTag(layer);
    if (!field) return;
    candidates = [field];
  } else {
    candidates = [];
    for (const [name, metadata] of layer.fieldMetadata ?? []) {
      if (metadata['emap:role'] === identityMetadata['emap:role']) candidates.push(name);
    }
  }
  let found;
  for (const field of candidates) {
    if (!/^EMAP_ID\d*$/.test(field)) continue;
    const identity = parseColumn(rows, field, storage);
    if (!identity) continue;
    if (found) return;
    found = identity;
  }
  return found;
}
