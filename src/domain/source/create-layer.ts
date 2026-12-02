import type {
  AppendedArc,
  ArcCollection,
  DataTable,
  GeometryType,
  LayerFieldDefinition,
  MapshaperDataset,
  MapshaperLayer,
} from '../../shared/types/mapshaper-types';
import type { ResolvedProjectCrs } from '../geo/crs-resolver';

/**
 * Options for creating one empty, editable data layer.
 * @example
 * const options: CreateLayerOptions = {
 *   name: 'places', geometryType: 'point', crs: 'EPSG:4326',
 *   fields: [{ name: 'name', type: 'string', defaultValue: '' }],
 * };
 * await map.createLayer('places', options);
 */
export interface CreateLayerOptions {
  name: string;
  geometryType: GeometryType;
  /** Input CRS; registered sources use the map's project CRS. */
  crs: string;
  fields?: readonly LayerFieldDefinition[];
}

interface LayerDatasetOperations {
  getAdapter(): {
    createArcCollection(arcs: AppendedArc[]): ArcCollection;
    createDataTable(records: Record<string, unknown>[]): DataTable;
  };
  normalizeProjectCrsMetadata(crs: string): string | undefined;
  resolveProjectCrsDefinition(crs: string): Promise<ResolvedProjectCrs>;
}

/** @internal Construct through the supplied allocator without importing a dummy feature. */
export async function createLayerDataset(
  options: CreateLayerOptions,
  operations: LayerDatasetOperations,
): Promise<MapshaperDataset> {
  const name = options.name?.trim();
  if (!name) throw new Error('Layer name is required');
  if (!['point', 'polyline', 'polygon'].includes(options.geometryType)) {
    throw new Error('Invalid layer geometryType');
  }
  const fields = (options.fields ?? []).map((field) => ({ ...field }));
  const names = new Set<string>();
  for (const field of fields) {
    if (!field.name?.trim() || names.has(field.name))
      throw new Error('Invalid or duplicate field name');
    names.add(field.name);
    if (!['string', 'number', 'boolean'].includes(field.type))
      throw new Error('Invalid field type');
    const value = field.defaultValue;
    if (
      value != null &&
      (typeof value !== field.type || (typeof value === 'number' && !Number.isFinite(value)))
    ) {
      throw new Error(`Invalid default value for field '${field.name}'`);
    }
  }
  if (!options.crs?.trim()) throw new Error('Layer CRS is required');
  await operations.resolveProjectCrsDefinition(options.crs);
  const adapter = operations.getAdapter();
  return {
    layers: [
      {
        name,
        geometry_type: options.geometryType,
        shapes: [],
        data: adapter.createDataTable([]),
        fields,
      },
    ],
    ...(options.geometryType === 'point' ? {} : { arcs: adapter.createArcCollection([]) }),
    info: { crs_string: operations.normalizeProjectCrsMetadata(options.crs) ?? options.crs },
  };
}

/** @internal Fresh record for drawing; each feature owns its properties. */
export function createLayerRecord(layer: MapshaperLayer): Record<string, unknown> {
  return Object.fromEntries(
    (layer.fields ?? []).map((field) => [field.name, field.defaultValue ?? null]),
  );
}
