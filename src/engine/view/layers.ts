import { compiledVectorStyle } from '../map/vector-style';
import type { MapLayerRef } from '../../domain/data/references';
import { validateLayer, type LayerSpecification } from '../../domain/style/specification';
import type { StyleChange } from '../../domain/style/view';
import { EmapError } from '../../shared/emap-error';
import { EventDispatcher } from '../../shared/events';
import type { Caller } from '../workspace/access';
import type { Catalog, DisplayBinding } from '../workspace/catalog';
import { checkId } from '../workspace/import/targets';
import { layerAvailable } from '../workspace/import/availability';

function missing(): never {
  throw new EmapError('NOT_FOUND', 'Display layer not found');
}

export class LayerStack extends EventDispatcher implements DisplayBinding {
  #items = new Map<string, LayerSpecification>();
  constructor(
    private readonly catalog: Catalog,
    private readonly caller: Caller,
    private readonly instanceId: string,
  ) {
    super();
  }

  resolve(input: LayerSpecification) {
    const spec = structuredClone(input);
    validateLayer(spec);
    checkId(spec.id);
    if ('dataset' in spec || 'datasetId' in spec)
      throw new EmapError('INVALID_INPUT', 'Use a source and optional source-layer');
    this.caller.assertRead(spec.source);
    const { layers, sources } = this.catalog.state;
    const source = sources.get(spec.source);
    if (!source || (!layerAvailable(source) && !source.snapshot.resourceByLayer))
      throw new EmapError('RESOURCE_UNAVAILABLE', 'Source not ready');
    const { type } = source.snapshot;
    if (spec.type === 'raster') {
      if (type !== 'raster' && type !== 'image' && type !== 'raster-tile')
        throw new EmapError('INVALID_INPUT', 'Raster paint requires an image, grid or tile source');
      return spec;
    }
    compiledVectorStyle(spec);
    if (type === 'vector-tile') {
      if (!spec['source-layer'])
        throw new EmapError('INVALID_INPUT', 'A tile sublayer is required');
      return spec;
    }
    const { layer } = layers.resolve(spec.source, spec['source-layer']);
    if (!layerAvailable(source, layer.id))
      throw new EmapError('RESOURCE_UNAVAILABLE', 'Layer is offline');
    if (
      layer.geometry_type === 'table' ||
      (spec.type === 'circle') !== (layer.geometry_type === 'point') ||
      (spec.type === 'fill' && layer.geometry_type !== 'polygon')
    ) {
      throw new EmapError('INVALID_INPUT', 'Display and native geometry types do not match');
    }
    spec['source-layer'] = layer.id;
    return spec;
  }
  *readable() {
    for (const layer of this.#items.values()) if (this.caller.readable(layer.source)) yield layer;
  }
  list() {
    return structuredClone([...this.readable()]);
  }
  get(id: string) {
    const value = this.#items.get(id);
    if (value && this.caller.readable(value.source)) return structuredClone(value);
  }
  require(id: string) {
    return this.get(id) ?? missing();
  }

  private insert(layer: LayerSpecification, before?: string) {
    if (before === undefined) {
      this.#items.set(layer.id, layer);
      return;
    }
    this.require(before);
    const result = new Map<string, LayerSpecification>();
    for (const [id, item] of this.#items) {
      if (id === before) result.set(layer.id, layer);
      if (id !== layer.id) result.set(id, item);
    }
    this.#items = result;
  }
  private changed(id: string, token?: string) {
    this.fire<StyleChange>('style', { layerId: id, layer: this.get(id), token });
  }
  add(input: LayerSpecification, before?: string) {
    if (this.#items.has(input.id))
      throw new EmapError('INVALID_INPUT', 'Display ID already exists');
    const layer = this.resolve(input);
    this.insert(layer, before);
    this.changed(layer.id);
  }
  update(id: string, update: (layer: LayerSpecification) => void, token?: string) {
    const next = this.require(id);
    update(next);
    this.#items.set(id, this.resolve(next));
    this.changed(id, token);
  }
  replace(items: readonly LayerSpecification[]) {
    const next = new Map<string, LayerSpecification>();
    for (const item of items) {
      if (next.has(item.id)) throw new EmapError('INVALID_INPUT', 'Duplicate display ID');
      next.set(item.id, this.resolve(item));
    }
    this.#items = next;
    this.fire('replace');
  }
  move(id: string, before?: string) {
    const layer = this.require(id);
    if (before === id) return;
    if (before === undefined) this.#items.delete(id);
    this.insert(layer, before);
    this.changed(id);
  }
  remove(id: string) {
    this.require(id);
    this.#items.delete(id);
    this.changed(id);
  }
  references(sourceId: string, dataLayerId?: string): MapLayerRef[] {
    const refs: MapLayerRef[] = [];
    for (const item of this.#items.values()) {
      if (item.source !== sourceId) continue;
      if (
        dataLayerId !== undefined &&
        (item.type === 'raster' || item['source-layer'] !== dataLayerId)
      )
        continue;
      refs.push({ instanceId: this.instanceId, layerId: item.id });
    }
    return refs;
  }
  detach(refs: readonly MapLayerRef[]) {
    for (const { instanceId, layerId } of refs) {
      if (instanceId === this.instanceId && this.#items.delete(layerId)) this.changed(layerId);
    }
  }
}
