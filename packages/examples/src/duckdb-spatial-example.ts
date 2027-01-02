import { duckDbToolbox } from '@mapseekai/emap/duckdb';
import { mountDuckDbWorkbench, type ToolRequest } from './duckdb-workbench';
export type DuckDbSpatialOperation =
  | 'centroid'
  | 'envelope'
  | 'convexHull'
  | 'boundary'
  | 'simplify'
  | 'simplifyPreserveTopology'
  | 'repairGeometry'
  | 'area'
  | 'length'
  | 'perimeter'
  | 'geometryType'
  | 'isValid'
  | 'isEmpty'
  | 'isSimple'
  | 'x'
  | 'y'
  | 'centroidX'
  | 'centroidY'
  | 'intersects'
  | 'contains'
  | 'within'
  | 'touches'
  | 'disjoint'
  | 'overlaps'
  | 'equals'
  | 'crosses'
  | 'covers'
  | 'coveredBy'
  | 'containsProperly'
  | 'distance'
  | 'distanceWithin'
  | 'densify'
  | 'multipartToSinglepart'
  | 'extractVertices'
  | 'pointToLine'
  | 'lineToPolygon'
  | 'polygonToLine'
  | 'near'
  | 'nearest'
  | 'spatialFilter'
  | 'spatialJoin'
  | 'attributeJoin'
  | 'dissolve'
  | 'collect'
  | 'merge'
  | 'append'
  | 'reproject';
type DuckDbSpatialExampleKind = 'geometry' | 'attribute' | 'relation';
type DuckDbSpatialControls = {
  readonly tolerance: boolean;
  readonly geographicGuard: boolean;
  readonly relationMode: boolean;
  readonly distance: boolean;
  readonly mask: boolean;
  readonly predicate: boolean;
  readonly field: boolean;
  readonly joinField: boolean;
  readonly crs: boolean;
};
export interface DuckDbSpatialOperationDefinition {
  readonly operation: DuckDbSpatialOperation;
  readonly kind: DuckDbSpatialExampleKind;
  readonly label: string;
  readonly controls: DuckDbSpatialControls;
}
export interface DuckDbSpatialExampleConfig {
  readonly id: string;
  readonly operation: DuckDbSpatialOperation;
}
function controls(partial: Partial<DuckDbSpatialControls> = {}): DuckDbSpatialControls {
  return {
    tolerance: false,
    geographicGuard: false,
    relationMode: false,
    distance: false,
    mask: false,
    predicate: false,
    field: false,
    joinField: false,
    crs: false,
    ...partial,
  };
}
const noControls = controls();
const toleranceControls = controls({ tolerance: true, geographicGuard: true });
const densifyControls = controls({ tolerance: true });
const relationControls = controls({ relationMode: true, mask: true });
const distanceControls = controls({ distance: true, mask: true });
const distanceWithinControls = controls({ relationMode: true, distance: true, mask: true });
const maskControls = controls({ mask: true });
const predicateControls = controls({ mask: true, predicate: true });
const joinKeyControls = controls({ mask: true, field: true, joinField: true });
const fieldControls = controls({ field: true });
const crsControls = controls({ crs: true });
function definition(
  operation: DuckDbSpatialOperation,
  kind: DuckDbSpatialExampleKind,
  label: string,
  controls = noControls,
): DuckDbSpatialOperationDefinition {
  return { operation, kind, label, controls };
}
export const duckDbSpatialOperationDefinitions: readonly DuckDbSpatialOperationDefinition[] = [
  definition('centroid', 'geometry', 'Centroid'),
  definition('envelope', 'geometry', 'Envelope'),
  definition('convexHull', 'geometry', 'Convex Hull'),
  definition('boundary', 'geometry', 'Boundary'),
  definition('simplify', 'geometry', 'Simplify', toleranceControls),
  definition(
    'simplifyPreserveTopology',
    'geometry',
    'Simplify Preserve Topology',
    toleranceControls,
  ),
  definition('repairGeometry', 'geometry', 'Repair Geometry'),
  definition('area', 'attribute', 'Area Attribute'),
  definition('length', 'attribute', 'Length Attribute'),
  definition('perimeter', 'attribute', 'Perimeter Attribute'),
  definition('geometryType', 'attribute', 'Geometry Type Attribute'),
  definition('isValid', 'attribute', 'Is Valid Attribute'),
  definition('isEmpty', 'attribute', 'Is Empty Attribute'),
  definition('isSimple', 'attribute', 'Is Simple Attribute'),
  definition('x', 'attribute', 'X Attribute'),
  definition('y', 'attribute', 'Y Attribute'),
  definition('centroidX', 'attribute', 'Centroid X Attribute'),
  definition('centroidY', 'attribute', 'Centroid Y Attribute'),
  definition('intersects', 'relation', 'Intersects', relationControls),
  definition('contains', 'relation', 'Contains', relationControls),
  definition('within', 'relation', 'Within', relationControls),
  definition('touches', 'relation', 'Touches', relationControls),
  definition('disjoint', 'relation', 'Disjoint', relationControls),
  definition('overlaps', 'relation', 'Overlaps', relationControls),
  definition('equals', 'relation', 'Equals', relationControls),
  definition('crosses', 'relation', 'Crosses', relationControls),
  definition('covers', 'relation', 'Covers', relationControls),
  definition('coveredBy', 'relation', 'Covered By', relationControls),
  definition('containsProperly', 'relation', 'Contains Properly', relationControls),
  definition('distance', 'attribute', 'Distance', distanceControls),
  definition('distanceWithin', 'relation', 'Distance Within', distanceWithinControls),
  definition('densify', 'geometry', 'Densify', densifyControls),
  definition('multipartToSinglepart', 'geometry', 'Multipart to Singlepart'),
  definition('extractVertices', 'geometry', 'Extract Vertices'),
  definition('pointToLine', 'geometry', 'Point to Line', fieldControls),
  definition('lineToPolygon', 'geometry', 'Line to Polygon'),
  definition('polygonToLine', 'geometry', 'Polygon to Line'),
  definition('near', 'relation', 'Near', maskControls),
  definition('nearest', 'relation', 'Nearest', maskControls),
  definition('spatialFilter', 'relation', 'Spatial Filter', predicateControls),
  definition('spatialJoin', 'relation', 'Spatial Join', predicateControls),
  definition('attributeJoin', 'relation', 'Attribute Join', joinKeyControls),
  definition('dissolve', 'geometry', 'Dissolve', fieldControls),
  definition('collect', 'geometry', 'Collect', fieldControls),
  definition('merge', 'relation', 'Merge', maskControls),
  definition('append', 'relation', 'Append', maskControls),
  definition('reproject', 'geometry', 'Reproject', crsControls),
];
export function getDuckDbSpatialOperationDefinition(
  operation: DuckDbSpatialOperation,
): DuckDbSpatialOperationDefinition {
  const result = duckDbSpatialOperationDefinitions.find(
    (definition) => definition.operation === operation,
  );
  if (!result) throw new Error(`Unknown DuckDB spatial operation: ${operation}`);
  return result;
}
export async function mountDuckDbSpatialExample(config: DuckDbSpatialExampleConfig): Promise<void> {
  let operation = getDuckDbSpatialOperationDefinition(config.operation);
  const operationSelect = document.getElementById('spatial-operation') as HTMLSelectElement | null;
  function control<T extends HTMLElement>(id: string, required: boolean): T | null {
    const element = document.getElementById(id) as T | null;
    if (!element && required) {
      throw new Error(`DuckDB spatial example is missing required control: #${id}`);
    }
    return element;
  }
  const allowGeographicInput = control<HTMLInputElement>(
    'allow-geographic',
    operation.controls.geographicGuard,
  );
  const toleranceInput = control<HTMLInputElement>('tolerance', operation.controls.tolerance);
  const distanceInput = control<HTMLInputElement>('distance', operation.controls.distance);
  const predicateSelect = control<HTMLSelectElement>('predicate', operation.controls.predicate);
  const fieldInput = control<HTMLInputElement>('field', operation.controls.field);
  const joinFieldInput = control<HTMLInputElement>('join-field', operation.controls.joinField);
  const crsInput = control<HTMLInputElement>('crs', operation.controls.crs);
  const relationMode = control<HTMLSelectElement>('relation-mode', operation.controls.relationMode);
  if (operationSelect?.value) {
    operation = getDuckDbSpatialOperationDefinition(
      operationSelect.value as DuckDbSpatialOperation,
    );
  }

  function updateControls() {
    if (operationSelect?.value)
      operation = getDuckDbSpatialOperationDefinition(
        operationSelect.value as DuckDbSpatialOperation,
      );
    for (const [id, enabled] of Object.entries({
      tolerance: operation.controls.tolerance,
      'allow-geographic': operation.controls.geographicGuard,
      'relation-mode': operation.controls.relationMode,
      'mask-layer': operation.controls.mask,
      'mask-file': operation.controls.mask,
      distance: operation.controls.distance,
      predicate: operation.controls.predicate,
      field: operation.controls.field,
      'join-field': operation.controls.joinField,
      crs: operation.controls.crs,
    })) {
      const node = document.getElementById(id) as HTMLInputElement | null;
      const section = node?.closest<HTMLElement>('.emap-example-field');
      if (section) section.hidden = !enabled;
      if (node && id !== 'mask-layer') node.disabled = !enabled;
    }
  }
  operationSelect?.addEventListener('change', updateControls);
  updateControls();
  await mountDuckDbWorkbench(config.id, () =>
    spatialRequest(operation, {
      tolerance: Number(toleranceInput?.value),
      project: allowGeographicInput?.checked,
      mode: relationMode?.value,
      predicate: predicateSelect?.value,
      distance: Number(distanceInput?.value),
      field: fieldInput?.value.trim(),
      joinField: joinFieldInput?.value.trim(),
      crs: crsInput?.value.trim(),
    }),
  );
}

interface SpatialValues {
  tolerance?: number;
  project?: boolean;
  mode?: string;
  predicate?: string;
  distance?: number;
  field?: string;
  joinField?: string;
  crs?: string;
}

export function spatialRequest(
  definition: DuckDbSpatialOperationDefinition,
  values: SpatialValues,
): ToolRequest {
  const { operation, controls } = definition;
  if (controls.relationMode || operation === 'distance') {
    return {
      tool: 'spatialRelation',
      project: operation === 'distance' || controls.distance,
      params: {
        predicate: operation,
        mode: operation === 'distance' ? 'attribute' : values.mode,
        ...(controls.distance ? { distance: values.distance } : {}),
      },
    };
  }
  const params: Record<string, unknown> = {};
  if (controls.tolerance)
    params[operation === 'densify' ? 'maxSegmentLength' : 'tolerance'] = values.tolerance;
  if (controls.predicate) params.predicate = values.predicate;
  if (controls.crs) params.targetCrs = values.crs;
  if (controls.joinField) {
    params.leftKey = values.field;
    params.rightKey = values.joinField;
  } else if (controls.field) params.groupBy = values.field ? [values.field] : [];
  return {
    tool: duckDbToolbox.require(operation).id,
    params,
    project: controls.geographicGuard
      ? values.project
      : duckDbToolbox.require(operation).crs === 'projected',
  };
}
