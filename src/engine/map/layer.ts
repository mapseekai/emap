import { cloneSymbolStyle, type SymbolStyle } from './symbol';
import { cloneIconOptions, type IconOptions } from './icon';
import { cloneLabelOptions, type LabelOptions } from './label';
import type {
  LineDashStyle,
  PointMarkerShape,
  PointStyle,
  StrokeStyle,
} from '../../shared/types/mapshaper-types';
import { EMAP_THEME_COLORS } from '../../shared/theme-colors';
import type { StyleExpression } from './style-expression';

/**
 * Paint options for polygon fills.
 *
 * @example
 * const paint: FillPaint = { 'fill-color': '#2f6f73', 'fill-opacity': 0.32 };
 */
export interface FillPaint {
  'fill-color'?: string | StyleExpression;
  'fill-opacity'?: number;
}

/**
 * Paint options for line and polygon outline strokes.
 *
 * @example
 * const paint: LinePaint = { 'line-color': '#335c99', 'line-width': 2 };
 */
export interface LinePaint {
  'line-color'?: string | StyleExpression;
  'line-width'?: number;
  /** Alternating dash and gap lengths in CSS pixels. */
  'line-dasharray'?: readonly number[];
  /** Named dash pattern. `arrow-dot` replaces repeated dots with directional arrows. */
  'line-dashstyle'?: LineDashStyle | StyleExpression;
  /** Arrow-to-arrow spacing in CSS pixels for `arrow-dot`. Default `32`. */
  'line-arrow-spacing'?: number;
  /** Arrow wing length in CSS pixels for `arrow-dot`. Default `6`. */
  'line-arrow-size'?: number;
}

export interface CirclePaint {
  'circle-color'?: string | StyleExpression;
  'circle-radius'?: number;
  'circle-fill'?: boolean;
  'circle-shape'?: PointMarkerShape | StyleExpression;
}

export interface FillLayerPaint extends FillPaint, LinePaint {}

export type LayerPaint = FillLayerPaint | LinePaint | CirclePaint;

export interface LayerLayout {
  visibility?: 'visible' | 'none';
}

interface LayerSpecificationBase {
  /** Preferred attached symbol settings. When present, label/icon are materialized compatibility views. */
  symbol?: SymbolStyle;
  /** Attached feature labels; not a standalone render/tree layer. */
  label?: LabelOptions;
  id: string;
  source: string;
  /** Native UUID or unique display name. Named styles can rebind when source data is replaced. */
  'source-layer'?: string;
  layout?: LayerLayout;
  /** 显示过滤器：MapLibre 子集表达式，必须逐要素求值为 boolean。数据不动，只影响渲染/拾取/属性过滤视图。 */
  filter?: StyleExpression;
  /** 显式 opt-in：按图层类型读取 mapshaper 兼容烘焙颜色字段（fill / stroke）。 */
  styleSource?: 'mapshaper';
}

export interface FillLayerSpecification extends LayerSpecificationBase {
  type: 'fill';
  paint?: FillLayerPaint;
}

export interface LineLayerSpecification extends LayerSpecificationBase {
  type: 'line';
  paint?: LinePaint;
}

export interface CircleLayerSpecification extends LayerSpecificationBase {
  type: 'circle';
  /** Optional image symbol replacing the circle, retaining layer/feature identity. */
  icon?: IconOptions;
  /** Omit or pass false to draw all points. An object enables grid thinning (default cell size: 8 CSS pixels). */
  pointLod?: false | { cellSize?: number };
  paint?: CirclePaint;
}

/**
 * Declarative layer configuration used by `Emap.addLayer`.
 *
 * @example
 * const layer: LayerSpecification = {
 *   id: 'points-circle',
 *   type: 'circle',
 *   source: 'example',
 *   paint: { 'circle-color': '#b3425f', 'circle-radius': 6 },
 * };
 */
export type LayerSpecification =
  | FillLayerSpecification
  | LineLayerSpecification
  | CircleLayerSpecification;

export type LayerType = LayerSpecification['type'];

export function cloneLayerSpecification(layer: LayerSpecification): LayerSpecification {
  const type = layer.type;
  if ('icon' in layer && layer.icon !== undefined && type !== 'circle')
    throw new Error('Icons are supported only on circle/point layers.');
  switch (type) {
    case 'fill':
    case 'line':
      return {
        ...layer,
        ...(layer.symbol !== undefined ? { symbol: cloneSymbolStyle(layer.symbol) } : {}),
        ...(layer.label ? { label: cloneLabelOptions(layer.label) } : {}),
        paint: layer.paint
          ? {
              ...layer.paint,
              ...(layer.paint['line-dasharray']
                ? { 'line-dasharray': [...layer.paint['line-dasharray']] }
                : {}),
            }
          : undefined,
        layout: layer.layout ? { ...layer.layout } : undefined,
        filter: layer.filter ? [...layer.filter] : undefined,
      };
    case 'circle':
      return {
        ...layer,
        ...(layer.symbol !== undefined ? { symbol: cloneSymbolStyle(layer.symbol) } : {}),
        ...(layer.icon && { icon: cloneIconOptions(layer.icon) }),
        ...(layer.label ? { label: cloneLabelOptions(layer.label) } : {}),
        ...(layer.pointLod && { pointLod: { ...layer.pointLod } }),
        paint: layer.paint ? { ...layer.paint } : undefined,
        layout: layer.layout ? { ...layer.layout } : undefined,
        filter: layer.filter ? [...layer.filter] : undefined,
      };
    default: {
      const unsupportedType: never = type;
      throw new Error(`Unsupported layer type "${String(unsupportedType)}"`);
    }
  }
}

export const DEFAULT_LAYER_COLOR = EMAP_THEME_COLORS.primary;

export function resolveStrokeStyle(
  paint: LinePaint | FillLayerPaint | undefined,
  lineScale: number,
): StrokeStyle {
  const p = paint || {};
  const fillColor =
    'fill-color' in p && typeof p['fill-color'] === 'string' ? p['fill-color'] : undefined;
  const dash = p['line-dasharray'];
  const dashStyle = typeof p['line-dashstyle'] === 'string' ? p['line-dashstyle'] : undefined;
  const parsedArrowSpacing =
    typeof p['line-arrow-spacing'] === 'number' ? Math.max(4, p['line-arrow-spacing']) : undefined;
  const parsedArrowSize =
    typeof p['line-arrow-size'] === 'number' ? Math.max(2, p['line-arrow-size']) : undefined;
  const arrowSpacing = parsedArrowSpacing ?? 32;
  const arrowSize = parsedArrowSize ?? 6;

  const dashType = dashStyle ?? (dash?.length ? 'dash' : 'solid');

  const getDash = (): readonly number[] | undefined => {
    if (!dashStyle) return dash?.map((length) => length * lineScale);
    if (dashType === 'dash') return [8 * lineScale, 6 * lineScale];
    if (dashType === 'dot') return [1.5 * lineScale, 5 * lineScale];
    if (dashType === 'dash-dot')
      return [12 * lineScale, 4 * lineScale, 3 * lineScale, 4 * lineScale];
    if (dashType === 'arrow-dot') return undefined;
    return undefined;
  };

  const resolvedDash = getDash();

  return {
    color:
      (typeof p['line-color'] === 'string' ? p['line-color'] : undefined) ||
      fillColor ||
      DEFAULT_LAYER_COLOR,
    width: (p['line-width'] ?? 0.8) * lineScale,
    dashType,
    ...(dashType === 'arrow-dot'
      ? {
          arrowSpacing,
          arrowSize,
        }
      : {}),
    ...(resolvedDash ? { dash: resolvedDash } : {}),
  };
}

export const POINT_MARKER_SHAPES = {
  circle: true,
  square: true,
  triangle: true,
  'triangle-down': true,
  diamond: true,
  pentagon: true,
  star: true,
  cross: true,
  x: true,
  hexagon: true,
  octagon: true,
} satisfies Record<PointMarkerShape, true>;

export function resolvePointStyle(paint: CirclePaint | undefined): PointStyle {
  const p = paint || {};
  const shape = p['circle-shape'];
  return {
    color:
      (typeof p['circle-color'] === 'string' ? p['circle-color'] : undefined) ||
      DEFAULT_LAYER_COLOR,
    radius: p['circle-radius'] ?? 4,
    fill: p['circle-fill'] !== false,
    shape:
      typeof shape === 'string' && Object.hasOwn(POINT_MARKER_SHAPES, shape) ? shape : 'circle',
  };
}
