import type { RasterStyle } from '../raster/types';
import type { LineDashStyle, PointMarkerShape } from '../../shared/types/mapshaper-types';

/** Supported safe expression syntax is evaluated against the committed attribute row. */
export type StyleExpression = readonly unknown[];

/** Visibility of a display layer is independent of label visibility. */
export interface LayerLayout {
  visibility?: 'visible' | 'none';
  'line-cap'?: 'round' | 'butt' | 'square';
  'line-join'?: 'round' | 'bevel' | 'miter';
}

/** Image attached to a circle or supplied by symbol.images. */
export interface IconOptions {
  url: string;
  enabled?: boolean;
  size?: number | readonly [number, number];
  anchor?: readonly [number, number];
  rotation?: number;
  offset?: readonly [number, number];
  opacity?: number;
  tint?: string;
  rect?: readonly [number, number, number, number];
}

/** Labels can use a column, literal or compiled expression. */
export interface LabelOptions {
  enabled?: boolean;
  field?: string;
  text?: string | StyleExpression;
  fontStack?: readonly string[];
  fontSize?: number;
  color?: string;
  haloColor?: string;
  haloWidth?: number;
  offset?: readonly [number, number];
  placement?: 'auto' | 'horizontal' | 'parallel';
  allowOverlap?: boolean;
  priority?: number | StyleExpression;
  minScale?: number;
  maxScale?: number;
  maxLabels?: number;
  padding?: number;
}

/** Symbol properties are independent of the geometry's paint. */
export interface SymbolLayout {
  visibility?: 'visible' | 'none';
  'text-field'?: string | StyleExpression;
  'text-size'?: number;
  'text-font'?: readonly string[];
  'text-offset'?: readonly [number, number];
  'text-allow-overlap'?: boolean;
  'text-padding'?: number;
  'icon-image'?: string;
  'icon-size'?: number;
  'icon-anchor'?:
    | 'center'
    | 'left'
    | 'right'
    | 'top'
    | 'bottom'
    | 'top-left'
    | 'top-right'
    | 'bottom-left'
    | 'bottom-right';
  'icon-rotate'?: number;
  'icon-offset'?: readonly [number, number];
}

/** Text and point image colors. */
export interface SymbolPaint {
  'text-color'?: string;
  'text-halo-color'?: string;
  'text-halo-width'?: number;
  'icon-opacity'?: number;
  'icon-color'?: string;
}

/** Named image with an optional source rectangle. */
export interface SymbolImage {
  url: string;
  size: number | readonly [number, number];
  rect?: readonly [number, number, number, number];
}

/** Native label controls retained by declarative symbols. */
export type SymbolLabeling = Pick<
  LabelOptions,
  'enabled' | 'placement' | 'priority' | 'maxLabels' | 'minScale' | 'maxScale'
>;

/** Native icon properties without a named layout counterpart. */
export type SymbolIconSettings = Pick<IconOptions, 'enabled' | 'anchor'>;

/** Named symbol resources and their independent visibility. */
export interface SymbolStyle {
  layout?: SymbolLayout;
  paint?: SymbolPaint;
  images?: Readonly<Record<string, SymbolImage>>;
  labeling?: SymbolLabeling;
  icon?: SymbolIconSettings;
}

/** A line paint also applies to polygon outlines. */
export interface LinePaint {
  'line-color'?: string | StyleExpression;
  'line-width'?: number;
  'line-opacity'?: number;
  'line-dasharray'?: readonly number[];
  'line-dashstyle'?: LineDashStyle | StyleExpression;
  'line-arrow-spacing'?: number;
  'line-arrow-size'?: number;
}
export interface FillPaint {
  'fill-color'?: string | StyleExpression;
  'fill-opacity'?: number;
}
/** Polygon style with optional independent outline. */
export interface FillLayerPaint extends FillPaint, LinePaint {}
/** Point marker style in logical pixels. */
export interface CirclePaint {
  'circle-color'?: string | StyleExpression;
  'circle-radius'?: number;
  'circle-fill'?: boolean;
  'circle-shape'?: PointMarkerShape | StyleExpression;
  'circle-opacity'?: number;
  'circle-stroke-color'?: string;
  'circle-stroke-width'?: number;
}

interface LayerBase {
  id: string;
  source: string;
  layout?: LayerLayout;
}
interface VectorBase extends LayerBase {
  'source-layer'?: string;
  filter?: StyleExpression;
  symbol?: SymbolStyle;
  label?: LabelOptions;
  styleSource?: 'mapshaper';
}

/** Polygon display. */
export interface FillLayerSpecification extends VectorBase {
  type: 'fill';
  paint?: FillLayerPaint;
}
/** Path or polygon stroke display. */
export interface LineLayerSpecification extends VectorBase {
  type: 'line';
  paint?: LinePaint;
}
/** Points and multipoints, optionally rendered as icons. */
export interface CircleLayerSpecification extends VectorBase {
  type: 'circle';
  paint?: CirclePaint;
  icon?: IconOptions;
  pointLod?: false | { cellSize?: number };
}
/** Rendering options never modify native samples or statistics. */
export interface RasterPaint extends RasterStyle {
  'raster-opacity'?: number;
  'raster-brightness-min'?: number;
  'raster-brightness-max'?: number;
  'raster-contrast'?: number;
  'raster-resampling'?: 'nearest' | 'linear';
}
/** Raster displays bind to a source, never a synthetic layer. */
export interface RasterLayerSpecification extends LayerBase {
  type: 'raster';
  'source-layer'?: never;
  paint?: RasterPaint;
}
/** Native vectors bind to exactly one data layer. */
export type VectorLayerSpecification =
  | FillLayerSpecification
  | LineLayerSpecification
  | CircleLayerSpecification;
/** Display settings belong to the map. */
export type LayerSpecification = VectorLayerSpecification | RasterLayerSpecification;
/** A display layer discriminator. */
export type LayerType = LayerSpecification['type'];
/** The union of declarative paint fields. */
export type LayerPaint = NonNullable<LayerSpecification['paint']>;

export function isVisible(spec: LayerSpecification): boolean {
  return spec.layout?.visibility !== 'none';
}

export function validateLayer(spec: LayerSpecification): void {
  if (
    !spec?.id?.trim() ||
    !spec.source?.trim() ||
    !['fill', 'circle', 'line', 'raster'].includes(spec.type)
  )
    throw new TypeError('Invalid display layer');
  if (
    spec.layout?.visibility !== undefined &&
    !['visible', 'none'].includes(spec.layout.visibility)
  )
    throw new TypeError('Invalid layer visibility');
  const cap = spec.layout?.['line-cap'],
    join = spec.layout?.['line-join'];
  if (cap !== undefined || join !== undefined) {
    if (spec.type !== 'line' && spec.type !== 'fill')
      throw new TypeError('Only path layers accept caps or joins');
    if (cap !== undefined && !['round', 'butt', 'square'].includes(cap))
      throw new TypeError('Invalid line cap');
    if (join !== undefined && !['round', 'bevel', 'miter'].includes(join))
      throw new TypeError('Invalid line join');
  }
  if (
    spec.type === 'circle' &&
    spec.pointLod &&
    spec.pointLod.cellSize !== undefined &&
    (!Number.isFinite(spec.pointLod.cellSize) || spec.pointLod.cellSize <= 0)
  )
    throw new RangeError('Invalid point LOD cell size');
  if (spec.type === 'raster') {
    const vectorKeys = [
      'source-layer',
      'filter',
      'symbol',
      'label',
      'icon',
      'pointLod',
      'styleSource',
    ];
    if (vectorKeys.some((key) => key in spec))
      throw new TypeError('Raster layers cannot select vector data or attach symbols');
    const allowed = [
      'bands',
      'stretch',
      'ranges',
      'opacity',
      'resampling',
      'raster-opacity',
      'raster-contrast',
      'raster-brightness-min',
      'raster-brightness-max',
      'raster-resampling',
    ];
    for (const key of Object.keys(spec.paint ?? {}))
      if (!allowed.includes(key)) throw new TypeError('Invalid raster paint property ' + key);
    const paint = spec.paint ?? {};
    const opacity = paint['raster-opacity'] ?? paint.opacity ?? 1;
    const dark = paint['raster-brightness-min'] ?? 0,
      light = paint['raster-brightness-max'] ?? 1;
    const contrast = paint['raster-contrast'] ?? 0;
    if (
      ![opacity, dark, light, contrast].every(Number.isFinite) ||
      opacity < 0 ||
      opacity > 1 ||
      dark < 0 ||
      light > 1 ||
      dark > light ||
      Math.abs(contrast) > 1
    )
      throw new RangeError('Invalid raster contrast, brightness or opacity');
    if (paint['raster-resampling'] && !['nearest', 'linear'].includes(paint['raster-resampling']))
      throw new TypeError('Invalid raster resampling');
  } else if (spec.filter !== undefined && !Array.isArray(spec.filter))
    throw new TypeError('Invalid vector filter');
}
