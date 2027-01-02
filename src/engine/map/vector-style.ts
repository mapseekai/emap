import type {
  CirclePaint,
  FillPaint,
  LinePaint,
  StyleExpression,
  VectorLayerSpecification,
} from '../../domain/style/specification';
import { validateIconOptions } from './icon';
import { validateLabelOptions } from './label';
import { compileStyleExpression } from './style-expression';
import { compileSymbolStyle } from './symbol';

function property(value: string | StyleExpression | undefined, fallback: string) {
  if (value === undefined || typeof value === 'string') return () => value ?? fallback;
  if (!Array.isArray(value)) throw new TypeError('Expected a string or style expression');
  const compiled = compileStyleExpression(value);
  return (attributes: Record<string, unknown> | undefined) => {
    const result = compiled(attributes);
    return typeof result === 'string' ? result : fallback;
  };
}

function compile(spec: VectorLayerSpecification) {
  const expression = spec.filter === undefined ? undefined : compileStyleExpression(spec.filter);
  const symbols = spec.symbol
    ? compileSymbolStyle(spec.symbol, spec.type)
    : { label: spec.label, icon: spec.type === 'circle' ? spec.icon : undefined };
  const { label, icon } = symbols;
  if (label) validateLabelOptions(label);
  if (icon) validateIconOptions(icon);
  const readText = label?.text !== undefined ? compileStyleExpression(label.text) : undefined;
  const priority =
    label?.priority !== undefined ? compileStyleExpression(label.priority) : undefined;
  const point: CirclePaint = spec.type === 'circle' ? (spec.paint ?? {}) : {};
  const line: LinePaint = spec.type !== 'circle' ? (spec.paint ?? {}) : {};
  const fill: FillPaint = spec.type === 'fill' ? (spec.paint ?? {}) : {};
  const legacy = spec.styleSource === 'mapshaper';
  const fillColor = point['circle-color'] ?? fill['fill-color'];
  const dynamic =
    legacy ||
    [fillColor, line['line-color'], point['circle-shape'], line['line-dashstyle']].some(
      Array.isArray,
    );
  return {
    expression,
    symbols,
    readText,
    priority,
    point,
    line,
    fill,
    legacy,
    dynamic,
    color: property(fillColor, '#4299db'),
    stroke: property(line['line-color'], spec.type === 'line' ? '#24465e' : 'none'),
    shape: property(point['circle-shape'], 'circle'),
    dash: property(line['line-dashstyle'], ''),
  };
}

const compiled = new WeakMap<VectorLayerSpecification, ReturnType<typeof compile>>();

export function compiledVectorStyle(spec: VectorLayerSpecification) {
  let result = compiled.get(spec);
  if (!result) {
    result = compile(spec);
    compiled.set(spec, result);
  }
  return result;
}
