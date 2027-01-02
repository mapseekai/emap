import type { DataLayer } from '../../../domain/data/dataset';
import type { VectorLayerSpecification } from '../../../domain/style/specification';
import type { PointMarkerShape } from '../../../shared/types/mapshaper-types';
import { compiledVectorStyle } from '../../map/vector-style';
import type { DatasetSpatialIndex, DatasetStyle, DatasetView } from '../geometry/dataset-painter';
import { PointLodCache, type PointSelection } from './point-lod';
import { visibleBox } from '../geometry/dataset-painter';

export interface SceneVector {
  spec: VectorLayerSpecification;
  index: DatasetSpatialIndex;
  layer: DataLayer;
  threshold?: number;
  omitted?: Uint8Array;
  geometryGeneration?: number;
}

export function vectorStyle(
  { spec, layer, index, threshold, omitted, geometryGeneration }: SceneVector,
  view: DatasetView,
  cache?: PointLodCache,
) {
  const record = (row: number) => layer.data?.getRecordAt(row);
  const {
    expression,
    symbols,
    readText,
    priority,
    point,
    line,
    fill,
    legacy,
    dynamic,
    color,
    stroke,
    shape,
    dash,
  } = compiledVectorStyle(spec);
  const accept = (row: number) => !expression || expression(record(row)) === true;
  const options: DatasetStyle = { threshold, omitted, geometryGeneration };
  const arrowSize = Math.max(2, line['line-arrow-size'] ?? 6);
  const radius = point['circle-radius'] ?? 4;
  const shapeSpec = point['circle-shape'] ?? 'circle';
  const tolerance =
    spec.type === 'circle'
      ? radius * (shapeSpec === 'circle' ? 1 : Math.SQRT2) +
        (point['circle-stroke-width'] ??
          (point['circle-stroke-color'] || point['circle-fill'] === false ? 1 : 0)) /
          2
      : (line['line-width'] ?? 1) / 2;
  const paint = (row: number): DatasetStyle => {
    const rowData = dynamic ? record(row) : undefined;
    const attributes = legacy ? rowData : undefined;
    const pattern = dash(rowData);
    const width = line['line-width'] ?? 1;
    const dashes =
      pattern === 'dash'
        ? [8, 6]
        : pattern === 'dot'
          ? [1.5, 5]
          : pattern === 'dash-dot'
            ? [12, 4, 3, 4]
            : pattern
              ? undefined
              : line['line-dasharray'];
    const arrow =
      pattern === 'arrow-dot'
        ? {
            spacing: Math.max(4, line['line-arrow-spacing'] ?? 32),
            size: arrowSize,
          }
        : undefined;
    const outline = typeof attributes?.stroke === 'string' ? attributes.stroke : stroke(rowData);
    const interior = typeof attributes?.fill === 'string' ? attributes.fill : color(rowData);
    if (spec.type === 'circle') {
      const filled = point['circle-fill'] !== false;
      return {
        ...options,
        radius,
        shape: shape(rowData) as PointMarkerShape,
        opacity: point['circle-opacity'],
        fill: filled ? interior : 'none',
        stroke: point['circle-stroke-color'] ?? (filled ? undefined : interior),
        strokeWidth: point['circle-stroke-width'] ?? 1,
      };
    }
    return {
      ...options,
      fill: spec.type === 'fill' ? interior : 'none',
      stroke: outline,
      strokeWidth: width,
      dash: dashes,
      cap: spec.layout?.['line-cap'],
      join: spec.layout?.['line-join'],
      strokeOpacity: line['line-opacity'] ?? 1,
      arrow,
      opacity: spec.type === 'fill' ? fill['fill-opacity'] : line['line-opacity'],
    };
  };
  const base = paint(0);
  let padding = base;
  const expandSymbols = (radius: number) => {
    padding = { ...base, radius: Math.max(radius, padding.radius ?? 0) };
  };
  if (Array.isArray(line['line-dashstyle'])) expandSymbols(arrowSize);
  const lod = spec.type === 'circle' && spec.pointLod;
  let selection: PointSelection | undefined;
  const points = () => {
    if (!lod || layer.geometry_type !== 'point') return;
    return (selection ??= (cache ?? new PointLodCache()).query(
      layer,
      index,
      spec,
      view,
      visibleBox(view, padding),
      lod.cellSize ?? 8,
      accept,
    ));
  };
  const candidates = () =>
    points()?.rows ?? index.search(layer, visibleBox(view, padding)).filter(accept);
  const batches = (): DatasetStyle[] => {
    const chosen = points();
    if (!dynamic) {
      if (chosen)
        return chosen.rows.length
          ? [{ ...base, rows: chosen.rows, pointParts: chosen.parts, pointLodKey: chosen.token }]
          : [];
      if (expression) base.filter = accept;
      return [base];
    }
    const result: DatasetStyle[] = [];
    let previous: string | undefined;
    let selected: number[] = [];
    for (const row of candidates()) {
      const style = paint(row);
      const key = [
        style.fill,
        style.stroke,
        style.shape,
        style.dash?.join(','),
        Boolean(style.arrow),
      ].join('/');
      if (key !== previous) {
        selected = [];
        result.push({ ...style, rows: selected, pointParts: chosen?.parts });
        previous = key;
      }
      selected.push(row);
    }
    if (chosen && result.length === 1) result[0].pointLodKey = chosen.token;
    return result;
  };
  const submitted = (row: number) => points()?.parts.has(row) ?? accept(row);
  return {
    accept,
    submitted,
    points,
    candidates,
    batches,
    paint,
    tolerance,
    symbols,
    readText,
    priority,
    expandSymbols,
  };
}
