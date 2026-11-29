import { EMAP_THEME_COLORS } from '../../shared/theme-colors';
import {
  readDataTableRows,
  type LineDashStyle,
  type MapshaperDataset,
  type MapshaperLayer,
  type PointMarkerShape,
} from '../../shared/types/mapshaper-types';
import {
  DEFAULT_LAYER_COLOR,
  type CirclePaint,
  type FillLayerPaint,
  type LinePaint,
} from './layer';
import {
  compileStyleExpression,
  isStyleExpression,
  type CompiledExpression,
  type StyleExpression,
} from './style-expression';

export interface StyleExtras {
  dashType?: LineDashStyle;
  shape?: PointMarkerShape;
}

export interface StyleResolution {
  styles: readonly string[];
  buckets: Uint32Array[];
  extras?: readonly StyleExtras[];
}

const LINE_DASH_STYLES: Record<string, true> = {
  solid: true,
  dash: true,
  dot: true,
  'dash-dot': true,
  'arrow-dot': true,
};
const POINT_MARKER_SHAPES: Record<string, true> = {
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
};

interface ExtraExpression {
  value: unknown;
  key: keyof StyleExtras;
  valid: Record<string, true>;
  compiled?: CompiledExpression;
}

interface CacheEntry {
  fingerprint: string;
  dataset: MapshaperDataset;
  layer: MapshaperLayer;
  attributeVersion: number;
  featureCount: number;
  resolution: StyleResolution;
  extraErrors: readonly unknown[];
}

export interface StyleWarn {
  layerId: string;
  buckets?: number;
  error?: unknown;
}

export class StyleResolver {
  private _cache = new Map<string, CacheEntry>();

  constructor(private readonly _opts: { onWarn?: (warn: StyleWarn) => void } = {}) {}

  resolveFill(args: {
    layerId: string;
    paint: FillLayerPaint | undefined;
    styleSource: 'mapshaper' | undefined;
    dataset: MapshaperDataset;
    layer: MapshaperLayer;
  }): StyleResolution | null {
    return this._resolveColor(args, args.paint?.['fill-color'], 'fill');
  }

  resolveLine(args: {
    layerId: string;
    paint: LinePaint | undefined;
    styleSource: 'mapshaper' | undefined;
    dataset: MapshaperDataset;
    layer: MapshaperLayer;
  }): StyleResolution | null {
    return this._resolveColor(args, args.paint?.['line-color'], 'stroke', [
      { value: args.paint?.['line-dashstyle'], key: 'dashType', valid: LINE_DASH_STYLES },
    ]);
  }

  resolveCircle(args: {
    layerId: string;
    paint: CirclePaint | undefined;
    styleSource: 'mapshaper' | undefined;
    dataset: MapshaperDataset;
    layer: MapshaperLayer;
  }): StyleResolution | null {
    return this._resolveColor(args, args.paint?.['circle-color'], 'fill', [
      { value: args.paint?.['circle-shape'], key: 'shape', valid: POINT_MARKER_SHAPES },
    ]);
  }

  private _resolveColor(
    args: {
      layerId: string;
      styleSource: 'mapshaper' | undefined;
      dataset: MapshaperDataset;
      layer: MapshaperLayer;
    },
    colorValue: string | StyleExpression | undefined,
    bakedField: 'fill' | 'stroke',
    extras: ExtraExpression[] = [],
  ): StyleResolution | null {
    const expr = isStyleExpression(colorValue) ? colorValue : null;
    const baked = expr === null && args.styleSource === 'mapshaper';
    const hasDynamicColor = expr !== null || (baked && typeof colorValue !== 'string');
    if (!hasDynamicColor && !extras.some((spec) => isStyleExpression(spec.value))) return null;

    let fingerprint: string | undefined;
    let fingerprintError: unknown;
    try {
      fingerprint = `${bakedField}|${JSON.stringify(colorValue ?? null)}|${args.styleSource ?? ''}|${extras
        .map((spec) => JSON.stringify(spec.value ?? null))
        .join('|')}`;
    } catch (error) {
      fingerprintError = error;
    }
    const cached = this._cache.get(args.layerId);
    const attributeVersion = args.dataset.attributeVersion ?? 0;
    const featureCount = args.layer.shapes?.length ?? 0;
    const hit =
      cached?.dataset === args.dataset &&
      cached.layer === args.layer &&
      cached.attributeVersion === attributeVersion &&
      cached.featureCount === featureCount
        ? cached
        : undefined;
    if (hit && hit.fingerprint === fingerprint) {
      for (const error of hit.extraErrors) this._opts.onWarn?.({ layerId: args.layerId, error });
      return hit.resolution;
    }

    const activeExtras: ExtraExpression[] = [];
    const extraErrors: unknown[] = [];
    for (const spec of extras) {
      if (!isStyleExpression(spec.value)) continue;
      try {
        spec.compiled = compileStyleExpression(spec.value);
        activeExtras.push(spec);
      } catch (error) {
        extraErrors.push(error);
        this._opts.onWarn?.({ layerId: args.layerId, error });
      }
    }
    if (!hasDynamicColor && activeExtras.length === 0) return null;
    if (fingerprint === undefined) throw fingerprintError;
    try {
      const resolution = this._rebuild(
        args,
        expr,
        bakedField,
        baked,
        typeof colorValue === 'string' ? colorValue : null,
        activeExtras,
      );
      this._cache.set(args.layerId, {
        fingerprint,
        dataset: args.dataset,
        layer: args.layer,
        attributeVersion,
        featureCount,
        resolution,
        extraErrors,
      });
      return resolution;
    } catch (error) {
      this._opts.onWarn?.({ layerId: args.layerId, error });
      return hit?.resolution ?? null;
    }
  }

  private _rebuild(
    args: {
      layerId: string;
      layer: MapshaperLayer;
    },
    expr: StyleExpression | null,
    bakedField: 'fill' | 'stroke',
    baked: boolean,
    staticColor: string | null,
    activeExtras: ExtraExpression[],
  ): StyleResolution {
    const shapes = args.layer.shapes ?? [];
    const records = args.layer.data ? readDataTableRows(args.layer.data, shapes.length) : [];
    const compiled: CompiledExpression | null = expr ? compileStyleExpression(expr) : null;

    const styles: string[] = [];
    const extras: StyleExtras[] = [];
    const styleIndex = new Map<string, number>();
    const nullColor = EMAP_THEME_COLORS.muted;
    const bucketLists: number[][] = [];

    for (let i = 0; i < shapes.length; i++) {
      let value: unknown = staticColor;
      try {
        if (compiled) value = compiled(records[i]);
        else if (baked && staticColor === null) value = records[i]?.[bakedField];
      } catch {
        value = null;
      }
      const hasColorSource = compiled !== null || baked || staticColor !== null;
      const color =
        typeof value === 'string' && value.length > 0
          ? value
          : hasColorSource
            ? nullColor
            : DEFAULT_LAYER_COLOR;
      let extraValues = '';
      const extra: StyleExtras = {};
      for (const spec of activeExtras) {
        let extraValue: unknown = null;
        try {
          extraValue = spec.compiled!(records[i]);
        } catch {
          extraValue = null;
        }
        const validValue =
          typeof extraValue === 'string' && spec.valid[extraValue] === true
            ? extraValue
            : undefined;
        extraValues += `|${validValue ?? ''}`;
        if (validValue !== undefined) {
          if (spec.key === 'dashType') extra.dashType = validValue as LineDashStyle;
          else extra.shape = validValue as PointMarkerShape;
        }
      }
      const key = activeExtras.length > 0 ? color + extraValues : color;
      let idx = styleIndex.get(key);
      if (idx === undefined) {
        idx = styles.length;
        styleIndex.set(key, idx);
        styles.push(color);
        extras.push(extra);
      }
      (bucketLists[idx] ??= []).push(i);
    }

    if (styles.length > 256) {
      this._opts.onWarn?.({ layerId: args.layerId, buckets: styles.length });
    }
    return {
      styles,
      buckets: bucketLists.map((list) => Uint32Array.from(list)),
      ...(activeExtras.length > 0 ? { extras } : {}),
    };
  }
}
