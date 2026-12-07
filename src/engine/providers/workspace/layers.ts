import {
  materializeSymbolLayer,
  replaceLayerSymbol,
  changeSymbolProperty,
} from '../../map/symbol-layer';
import { withSymbolIcon, withSymbolLabel } from '../../map/symbol-compat';
import type { SymbolStyle, SymbolLayout, SymbolPaint } from '../../map/symbol';
import { cloneIconOptions, type IconOptions } from '../../map/icon';
import { cloneLabelOptions, validateLabelOptions, type LabelOptions } from '../../map/label';
import type { LayerChangeReason } from '../../core/event-map';
import { EventDispatcher } from '../../core/events';
import { FilterEvaluationError, FilterResolver } from '../../map/filter-resolver';
import {
  cloneLayerSpecification,
  DEFAULT_LAYER_COLOR,
  type LayerPaint,
  type LayerSpecification,
} from '../../map/layer';
import { resolveStyleLayer } from '../../map/layer-registry';
import { addLayerKey, type MutableLayerKeyIndex } from '../../map/structured-keys';
import {
  compileStyleExpression,
  isStyleExpression,
  type StyleExpression,
} from '../../map/style-expression';
import { StyleResolver } from '../../map/style-resolver';
import { getLayerId, isLayerUuid } from '../../../domain/source/layer-utils';
import type { MapshaperLayer } from '../../../shared/types/mapshaper-types';
import type { DocumentContract as WorkspaceDocument } from '../../../runtime/services/contracts/document';
import type { RenderSignalsContract as RenderSignals } from '../../../runtime/services/contracts/signals';

function assertValidPaint(
  id: string,
  paint: LayerPaint | Record<string, unknown> | undefined,
): void {
  if (!paint) return;
  for (const [key, value] of Object.entries(paint)) {
    if (isStyleExpression(value)) {
      try {
        compileStyleExpression(value);
      } catch (err) {
        if (err instanceof Error) {
          throw new Error(`Layer "${id}" paint "${key}": ${err.name}: ${err.message}`, {
            cause: err,
          });
        }
        throw err;
      }
    }
  }
}

function assertValidPointLod(layer: LayerSpecification): void {
  if ('pointLod' in layer && layer.pointLod !== undefined) {
    const lod = layer.pointLod;
    if (
      layer.type !== 'circle' ||
      (lod !== false &&
        (!lod ||
          typeof lod !== 'object' ||
          Array.isArray(lod) ||
          Object.keys(lod).some((key) => key !== 'cellSize') ||
          (lod.cellSize !== undefined &&
            (typeof lod.cellSize !== 'number' ||
              !Number.isFinite(lod.cellSize) ||
              lod.cellSize < 1 ||
              lod.cellSize > 64))))
    ) {
      throw new Error(
        `Layer "${layer.id}": pointLod must be false or { cellSize: 1..64 } on a circle layer`,
      );
    }
  }
}

function assertValidFilter(id: string, filter: StyleExpression | undefined): void {
  if (filter === undefined) return;
  try {
    compileStyleExpression(filter);
  } catch (err) {
    throw new Error(
      `Layer "${id}" filter: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`,
      { cause: err },
    );
  }
}

interface Dependencies {
  document: Pick<WorkspaceDocument, '_sources' | 'layers'>;
  events: EventDispatcher;
  signals: RenderSignals;
}

export class LayerServiceImpl {
  _layers: LayerSpecification[] = [];

  private readonly sourceLayerNames = new WeakMap<LayerSpecification, string>();

  _styleResolver = new StyleResolver({
    onWarn: (w) => this.deps.events.fire('warning', w),
  });

  _filterResolver = new FilterResolver({
    onError: (e) =>
      this.deps.events.fire('error', {
        error: e.error,
        layerId: e.layerId,
        filterExpression: e.expression,
        valueType: e.error instanceof FilterEvaluationError ? e.error.valueType : undefined,
      }),
  });

  _effectiveLayersCache: LayerSpecification[] = [];

  _defaultLayersDirty = true;

  public addLayer(layer: LayerSpecification, before?: string): void {
    if (!this.deps.document._sources.has(layer.source)) {
      throw new Error(`Source "${layer.source}" not found`);
    }
    if (this._layers.some((l) => l.id === layer.id)) {
      throw new Error(`Layer "${layer.id}" already exists`);
    }
    assertValidPointLod(layer);
    if (layer.symbol !== undefined) layer = materializeSymbolLayer(layer);
    if (layer.label !== undefined) validateLabelOptions(layer.label);
    assertValidPaint(layer.id, layer.paint);
    assertValidFilter(layer.id, layer.filter);
    const style = cloneLayerSpecification(layer);
    const selector = style['source-layer'];
    if (selector !== undefined) {
      const target = this.deps.document.layers.resolve(style.source, selector);
      if (!isLayerUuid(selector) && (!target || target.name === selector)) {
        this.sourceLayerNames.set(style, selector);
      }
      if (isLayerUuid(target?.id)) style['source-layer'] = target.id;
    }
    if (before) {
      const idx = this._layers.findIndex((l) => l.id === before);
      if (idx === -1) {
        throw new Error(`Layer "${before}" not found`);
      }
      this._layers.splice(idx, 0, style);
    } else {
      this._layers.push(style);
    }
    this._defaultLayersDirty = true;
    this.deps.signals.requestRender();
    this._fireLayerChange('add', layer.id);
  }

  public removeLayer(id: string): void {
    const idx = this._layers.findIndex((l) => l.id === id);
    if (idx !== -1) {
      this._layers.splice(idx, 1);
      this._filterResolver.clear(id);
      this.deps.events.fire('rendercacheclear', { layerId: id });
      this._defaultLayersDirty = true;
      this.deps.signals.requestRender();
      this._fireLayerChange('remove', id);
    }
  }

  public getLayer(id: string): LayerSpecification | undefined {
    const layer = this._layers.find((candidate) => candidate.id === id);
    return layer ? cloneLayerSpecification(layer) : undefined;
  }

  public getLayers(): readonly LayerSpecification[] {
    return this._layers.map(cloneLayerSpecification);
  }

  public getRenderedLayers(): readonly LayerSpecification[] {
    return this._getEffectiveLayers().map(cloneLayerSpecification);
  }

  _rebindNamedLayers(sourceId: string, dataReplaced: boolean): void {
    const registry = this.deps.document.layers;
    for (const style of this._layers) {
      if (style.source !== sourceId) continue;
      const name = this.sourceLayerNames.get(style);
      if (name === undefined) continue;
      const selector = style['source-layer'];
      if (isLayerUuid(selector) && (!dataReplaced || registry.resolve(sourceId, selector)))
        continue;
      const target = resolveStyleLayer(registry, sourceId, { name });
      if (isLayerUuid(target?.id)) style['source-layer'] = target.id;
    }
  }

  private writableLayers(): LayerSpecification[] {
    if (!this._layers.length) {
      const registry = this.deps.document.layers;
      this._layers = this._getEffectiveLayers().map((layer) => {
        const style = cloneLayerSpecification(layer);
        const selector = style['source-layer'];
        if (isLayerUuid(selector)) {
          const target = registry.resolve(style.source, selector);
          const name = target?.name;
          if (name && resolveStyleLayer(registry, style.source, { name }) === target) {
            this.sourceLayerNames.set(style, name);
          }
        }
        return style;
      });
    }
    return this._layers;
  }

  public setLayerVisibility(id: string, visibility: 'visible' | 'none'): void {
    const effective = this._getEffectiveLayers();
    const index = effective.findIndex((layer) => layer.id === id);
    if (index < 0 || (effective[index].layout?.visibility ?? 'visible') === visibility) return;
    const layer = this.writableLayers()[index];
    if (!layer.layout) layer.layout = {};
    layer.layout.visibility = visibility;
    this.deps.signals.requestRender();
    this._fireLayerChange('visibility', id);
  }

  public setPaintProperty(id: string, name: string, value: unknown): void {
    const effective = this._getEffectiveLayers();
    const index = effective.findIndex((layer) => layer.id === id);
    if (index < 0) return;
    assertValidPaint(id, { [name]: value });
    const paint = effective[index].paint;
    if (!this._layers.length && Object.is(paint && Reflect.get(paint, name), value)) return;
    const layer = this.writableLayers()[index];
    layer.paint = { ...layer.paint, [name]: value };
    this.deps.signals.requestRender();
  }

  public setLayerSymbol(id: string, symbol: SymbolStyle | null): void {
    this._updateSymbolLayer(id, (layer) =>
      !this._layers.length && !layer.symbol && symbol === null
        ? layer
        : replaceLayerSymbol(layer, symbol),
    );
  }

  public removeLayerSymbol(id: string): void {
    this.setLayerSymbol(id, null);
  }
  public setSymbolLayoutProperty<K extends keyof SymbolLayout>(
    id: string,
    name: K,
    value: SymbolLayout[K] | null,
  ): void {
    this.setSymbolProperty(id, 'layout', name, value);
  }
  public setSymbolPaintProperty<K extends keyof SymbolPaint>(
    id: string,
    name: K,
    value: SymbolPaint[K] | null,
  ): void {
    this.setSymbolProperty(id, 'paint', name, value);
  }
  private setSymbolProperty(
    id: string,
    section: 'layout' | 'paint',
    name: string,
    value: unknown,
  ): void {
    this._updateSymbolLayer(id, (layer) => {
      const next = changeSymbolProperty(layer, section, name, value);
      if (
        !this._layers.length &&
        value == null &&
        !layer.symbol &&
        !layer.label &&
        !(layer.type === 'circle' && layer.icon)
      )
        return layer;
      return next;
    });
  }
  private _updateSymbolLayer(
    id: string,
    update: (layer: LayerSpecification) => LayerSpecification,
  ): void {
    const effective = this._getEffectiveLayers();
    const index = effective.findIndex((layer) => layer.id === id);
    if (index < 0) throw new Error(`Layer "${id}" not found`);
    const next = update(effective[index]);
    if (next === effective[index]) return;
    const layers = this.writableLayers();
    const name = this.sourceLayerNames.get(layers[index]);
    if (name !== undefined) this.sourceLayerNames.set(next, name);
    layers[index] = next;
    this.deps.signals.requestRender();
    this._fireLayerChange('effective', id);
  }

  public setLayerIcon(id: string, options: IconOptions | null): void {
    const icon = options === null ? undefined : cloneIconOptions(options);
    this._updateSymbolLayer(id, (layer) => {
      if (layer.type !== 'circle')
        throw new Error('Icons are supported only on circle/point layers.');
      if (!this._layers.length && !layer.symbol && !layer.icon && !icon) return layer;
      return layer.symbol
        ? replaceLayerSymbol(layer, withSymbolIcon(layer.symbol, icon ?? null))
        : { ...layer, icon };
    });
  }

  public setLayerLabel(id: string, options: LabelOptions | null): void {
    const label = options === null ? undefined : cloneLabelOptions(options);
    this._updateSymbolLayer(id, (layer) => {
      if (!this._layers.length && !layer.symbol && !layer.label && !label) return layer;
      return layer.symbol
        ? replaceLayerSymbol(layer, withSymbolLabel(layer.symbol, label ?? null))
        : { ...layer, label };
    });
  }

  public setFilter(id: string, expression: StyleExpression | null): void {
    const effective = this._getEffectiveLayers();
    const index = effective.findIndex((layer) => layer.id === id);
    if (index < 0) return;
    if (expression !== null) assertValidFilter(id, expression);
    if (!this._layers.length && (effective[index].filter ?? null) === expression) return;
    const layer = this.writableLayers()[index];
    layer.filter = expression === null ? undefined : expression;
    this._filterResolver.clear(id);
    this.deps.signals.requestRender();
    this._fireLayerChange('filter', id);
  }

  public getFilter(id: string): StyleExpression | undefined {
    return this.getLayer(id)?.filter;
  }

  public moveLayer(id: string, beforeId?: string): void {
    const effective = this._getEffectiveLayers();
    const from = effective.findIndex((layer) => layer.id === id);
    if (from < 0 || id === beforeId) return;
    const before = beforeId ? effective.findIndex((layer) => layer.id === beforeId) : -1;
    const end = before < 0 ? effective.length : before;
    const to = from < end ? end - 1 : end;
    if (!this._layers.length && from === to) return;
    const layers = this.writableLayers();
    const [layer] = layers.splice(from, 1);
    layers.splice(to, 0, layer);
    this._defaultLayersDirty = true;
    this.deps.signals.requestRender();
    this._fireLayerChange('effective', id);
  }

  _fireLayerChange(
    reason: LayerChangeReason,
    layerId?: string,
    renderedLayers?: readonly LayerSpecification[],
  ): void {
    const layers = renderedLayers
      ? renderedLayers.map(cloneLayerSpecification)
      : this.getRenderedLayers();
    this.deps.events.fire('layerchange', { reason, layerId, layers });
  }

  _getEffectiveLayers(): LayerSpecification[] {
    if (this._layers.length > 0) return this._layers;

    if (!this._defaultLayersDirty) {
      return this._effectiveLayersCache;
    }

    const defaults: LayerSpecification[] = [];
    for (const [sourceId, source] of this.deps.document._sources) {
      const mapshaperLayers = source.getLayers() as MapshaperLayer[];
      if (mapshaperLayers.length === 0) {
        defaults.push({
          id: `${sourceId}:default`,
          type: 'line',
          source: sourceId,
          paint: { 'line-color': DEFAULT_LAYER_COLOR, 'line-width': 0.8 },
        });
      } else {
        for (let i = 0; i < mapshaperLayers.length; i++) {
          const ml = mapshaperLayers[i];
          const layerId = getLayerId(ml, i);
          const geomType = ml.geometry_type;
          if (geomType === 'polygon') {
            defaults.push({
              id: `${sourceId}:${layerId}`,
              type: 'fill',
              source: sourceId,
              'source-layer': layerId,
              paint: {
                'fill-color': DEFAULT_LAYER_COLOR,
                'fill-opacity': 0.25,
                'line-color': DEFAULT_LAYER_COLOR,
                'line-width': 0.8,
              },
            });
          } else if (geomType === 'point') {
            defaults.push({
              id: `${sourceId}:${layerId}`,
              type: 'circle',
              source: sourceId,
              'source-layer': layerId,
              paint: { 'circle-color': DEFAULT_LAYER_COLOR, 'circle-radius': 4 },
            });
          } else {
            defaults.push({
              id: `${sourceId}:${layerId}`,
              type: 'line',
              source: sourceId,
              'source-layer': layerId,
              paint: { 'line-color': DEFAULT_LAYER_COLOR, 'line-width': 0.8 },
            });
          }
        }
      }
    }

    this._effectiveLayersCache = defaults;
    this._defaultLayersDirty = false;
    return defaults;
  }

  _getVisibleLayerKeys(): MutableLayerKeyIndex {
    const keys: MutableLayerKeyIndex = new globalThis.Map<string, Set<string>>();
    const layers = this._getEffectiveLayers();
    for (const layer of layers) {
      if (layer.layout?.visibility === 'none') continue;
      const source = this.deps.document._sources.get(layer.source);
      if (!source) continue;
      const ml = resolveStyleLayer(this.deps.document.layers, layer.source, layer['source-layer']);
      if (ml) {
        const mapshaperLayers = source.getLayers() as MapshaperLayer[];
        const idx = mapshaperLayers.indexOf(ml);
        const lid = getLayerId(ml, idx >= 0 ? idx : 0);
        addLayerKey(keys, layer.source, lid);
      }
    }
    return keys;
  }

  _featureMaskForPick = (sourceId: string, dataLayerId: string): Uint8Array | null => {
    const source = this.deps.document._sources.get(sourceId);
    if (!source) return null;
    let union: Uint8Array | null = null;
    for (const layer of this._getEffectiveLayers()) {
      if (layer.source !== sourceId) continue;
      if (layer.layout?.visibility === 'none') continue;
      const ml = resolveStyleLayer(this.deps.document.layers, layer.source, layer['source-layer']);
      if (!ml?.shapes) continue;
      const mapshaperLayers = source.getLayers() as MapshaperLayer[];
      const idx = mapshaperLayers.indexOf(ml);
      if (getLayerId(ml, idx >= 0 ? idx : 0) !== dataLayerId) continue;
      if (!layer.filter) return null;
      const dataset = source.getDataset?.();
      if (!dataset) return null;
      const mask = this._filterResolver.mask({
        layerId: layer.id,
        filter: layer.filter,
        dataset,
        layer: ml,
      });
      if (!mask) return null;
      if (!union) {
        union = mask.slice();
      } else {
        for (let i = 0; i < union.length; i++) union[i]! = union[i]! | mask[i]!;
      }
    }
    return union;
  };

  _resolveRenderLayerTarget(renderLayerId: string): { sourceId: string; layerId: string } | null {
    const spec = this._getEffectiveLayers().find((l) => l.id === renderLayerId);
    if (!spec) return null;
    const source = this.deps.document._sources.get(spec.source);
    const ml = resolveStyleLayer(this.deps.document.layers, spec.source, spec['source-layer']);
    if (!source || !ml) return null;
    const mapshaperLayers = source.getLayers() as MapshaperLayer[];
    const idx = mapshaperLayers.indexOf(ml);
    return { sourceId: spec.source, layerId: getLayerId(ml, idx >= 0 ? idx : 0) };
  }

  _filterMaskForRenderLayer(renderLayerId: string): Uint8Array | null {
    const spec = this._getEffectiveLayers().find((l) => l.id === renderLayerId);
    if (!spec?.filter) return null;
    const source = this.deps.document._sources.get(spec.source);
    const ml = resolveStyleLayer(this.deps.document.layers, spec.source, spec['source-layer']);
    const dataset = source?.getDataset?.();
    if (!source || !ml?.shapes || !dataset) return null;
    return this._filterResolver.mask({
      layerId: spec.id,
      filter: spec.filter,
      dataset,
      layer: ml,
    });
  }

  constructor(private readonly deps: Dependencies) {}
}
