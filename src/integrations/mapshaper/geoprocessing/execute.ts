import { getDefaultMapshaperAdapter } from '../adapter';
import { projectionDefinition } from '../../projection/transform';
import { toMapshaperDataset } from '../topology/native';
import { groupRings } from '../../../domain/data/geometry';
import type { GeometryType, VectorDataset, XY } from '../../../domain/data/dataset';
import { normalizePointShape } from '../../../domain/source/layer-utils';
import type { ParsedCommand } from '../../../shared/types/mapshaper-commands';
import type { MapshaperDataset, PathShape } from '../../../shared/types/mapshaper-types';

function commandOptions(command: string, options: Readonly<Record<string, unknown>>) {
  switch (command) {
    case 'divide':
      return { source: 'mask', fields: options.fields, force: options.force === true };
    case 'filter-bounds':
      return { bbox: options.bbox };
    case 'filter-islands':
      return {
        min_area: options.minArea,
        min_vertices: options.minVertices,
        remove_empty: options.removeEmpty === true,
      };
    case 'filter-slivers':
      return {
        min_area: options.minArea,
        sliver_control: options.weighted ? 1 : 0,
        remove_empty: options.removeEmpty === true,
      };
    case 'affine':
      return {
        shift: options.shift,
        rotate: options.rotate,
        anchor: options.anchor,
        scale: options.scale,
      };
    case 'clip':
    case 'erase':
      return options.maskLayerId ? { source: 'mask' } : { bbox: options.bbox };
    case 'mosaic':
      return options.noSnap
        ? { no_snap: true }
        : options.snapInterval !== undefined
          ? { snap_interval: String(options.snapInterval) }
          : {};
    case 'buffer':
      return { radius: String(options.distance), planar: true };
    case 'simplify': {
      const threshold =
        options.percentage !== undefined
          ? { percentage: String(options.percentage) + '%' }
          : options.interval !== undefined
            ? { interval: String(options.interval) }
            : { resolution: options.resolution };
      return {
        ...threshold,
        planar: true,
        keep_shapes: options.keepShapes === true,
        ...(options.method ? { method: options.method } : {}),
      };
    }
    case 'points':
      return { [String(options.mode)]: true };
    case 'dissolve':
      return {
        ...(options.field ? { fields: [options.field] } : {}),
        multipart: options.multipart === true,
      };
    case 'snap':
      return { interval: String(options.interval) };
    case 'union':
    case 'clean':
    case 'explode':
    case 'lines':
    case 'innerlines':
    case 'polygons':
      return {};
    default:
      throw new TypeError('Unknown geometry operation');
  }
}

function exportResult(dataset: MapshaperDataset) {
  const adapter = getDefaultMapshaperAdapter();
  const layer = dataset.layers[0];
  if (!layer || dataset.layers.length !== 1 || !layer.geometry_type)
    throw new Error('Expected one spatial operation result');
  const geometryType: GeometryType = layer.geometry_type;
  const records = layer.data?.getRecords?.();
  const features = (layer.shapes ?? []).map((shape, index) => {
    const feature = { type: 'Feature', properties: records?.[index] ?? {} };
    if (!shape) return { ...feature, geometry: null };
    if (geometryType === 'point')
      return {
        ...feature,
        geometry: { type: 'MultiPoint', coordinates: normalizePointShape(shape) },
      };
    if (!dataset.arcs) throw new Error('Missing result topology');
    const { pathData } = adapter.exportPathData(shape as PathShape, dataset.arcs, geometryType);
    const parts: XY[][] = pathData.map((part) => part.points);
    if (!parts.length) return { ...feature, geometry: null };
    const geometry =
      geometryType === 'polygon'
        ? { type: 'MultiPolygon', coordinates: groupRings(parts) }
        : { type: 'MultiLineString', coordinates: parts };
    return { ...feature, geometry };
  });
  return { geometryType, features };
}

export async function processGeometry(
  input: VectorDataset,
  command: string,
  options: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const working = toMapshaperDataset(input);
  // Without the CRS, Mapshaper treats small projected coordinates as longitude and latitude.
  const crs = input.info.crs;
  if (crs && crs.type !== 'unknown') working.info = { crs_string: projectionDefinition(crs) };
  working.layers[0]!.name = 'subject';
  if (working.layers[1]) working.layers[1].name = 'mask';
  if (command === 'intersections') {
    const adapter = getDefaultMapshaperAdapter();
    const hits = working.arcs
      ? adapter.findSegmentIntersections(working.arcs, {
          tolerance: typeof options.tolerance === 'number' ? options.tolerance : undefined,
        })
      : [];
    signal?.throwIfAborted();
    if (!hits.length || !working.arcs) return { geometryType: 'point' as const, features: [] };
    const points = adapter.getIntersectionLayer(hits, working.layers[0]!, working.arcs);
    return exportResult({ layers: [points] });
  }
  // Mapshaper tests coordinate magnitude for planarity. A small projected tile also fits in geographic bounds.
  if (working.arcs && options.minArea !== undefined)
    Object.defineProperty(working.arcs, 'isPlanar', { value: () => true });
  if (command === 'mosaic' && working.layers[1]) {
    const [subject, mask] = working.layers;
    if (subject.geometry_type !== 'polygon' || mask.geometry_type !== 'polygon')
      throw new Error('Mosaic requires polygon layers');
    // A mosaic is a subdivision of all input boundaries and has no source row table.
    working.layers = [
      {
        name: 'subject',
        geometry_type: 'polygon',
        shapes: [...(subject.shapes ?? []), ...(mask.shapes ?? [])],
      },
    ];
  }
  const name = command === 'filter-bounds' ? 'filter-geom' : command;
  const commands: ParsedCommand[] = [
    { name: 'target', options: { target: command === 'union' ? 'subject,mask' : 'subject' } },
    { name, options: commandOptions(command, options) },
  ];
  const result = await getDefaultMapshaperAdapter().runOnDatasetParsed(commands, working);
  signal?.throwIfAborted();
  result.arcs?.flatten?.();
  if (command === 'divide' || command === 'clip' || command === 'erase') {
    result.layers = result.layers.filter((layer) => layer.name !== 'mask');
  }
  return exportResult(result);
}
