import type * as maplibregl from 'maplibre-gl';
import type { PreparedMapLibreOverlayStyle } from './maplibre-overlay-style';
import type {
  MapLibreOverlayResourceService,
  MapLibreService,
  MapLibreServiceErrorEvent,
  MapLibreServiceState,
} from './maplibre-service';
import { isResourceOverlayService } from './service-definitions';

type ResourceKind = 'source' | 'layer';

interface OwnedResource {
  generation: number;
  handle: unknown;
  owner: 'runtime' | 'style';
}

interface OverlayResourceState {
  sources: Map<string, OwnedResource>;
  layers: Map<string, OwnedResource>;
  installed?: { revision: number; definition: MapLibreOverlayResourceService };
}

export interface OverlayResourceOwner {
  definition: MapLibreService;
  state: MapLibreServiceState;
  definitionRevision: number;
  preparedStyle?: { definitionRevision: number; value: PreparedMapLibreOverlayStyle };
  resources: OverlayResourceState;
}

interface MutationContext {
  serviceId: string;
  phase: ResourceKind;
  error?: Error;
}

interface ResourceAccess<Owner> {
  records: ReadonlyMap<string, Owner>;
  getMap(): maplibregl.Map | null;
  getStyleGeneration(): number;
  assertCurrentOperation(record: Owner, operationRevision: number): void;
  assertStyleGeneration(generation: number): void;
  recordError(error: Error, phase: MapLibreServiceErrorEvent['phase'], serviceId?: string): void;
}

export function createOverlayResourceState(previous?: OverlayResourceState): OverlayResourceState {
  return {
    sources: new Map(previous?.sources),
    layers: new Map(previous?.layers),
    installed: previous?.installed,
  };
}

export class MapLibreOverlayResources<Owner extends OverlayResourceOwner> {
  private _mutationContext: MutationContext | null = null;
  private readonly _installing = new Set<Owner>();

  constructor(private readonly _access: ResourceAccess<Owner>) {}

  get installing(): boolean {
    return this._installing.size > 0;
  }

  captureMutationError(error: Error): boolean {
    const context = this._mutationContext;
    if (!context) return false;
    context.error = error;
    this._access.recordError(error, context.phase, context.serviceId);
    return true;
  }

  reset(): void {
    for (const record of this._access.records.values()) {
      record.resources.layers.clear();
      record.resources.sources.clear();
      record.resources.installed = undefined;
    }
  }

  setStyleVisibility(record: Owner, visible: boolean, operationRevision: number): void {
    const map = this._access.getMap();
    const prepared = record.preparedStyle?.value;

    if (!map || !prepared) return;
    for (const layerId of prepared.layerIds) {
      this._access.assertCurrentOperation(record, operationRevision);
      if (!map.getLayer(layerId)) continue;
      map.setLayoutProperty(
        layerId,
        'visibility',
        visible ? (prepared.layerVisibility.get(layerId) ?? 'visible') : 'none',
      );
    }
  }

  hasStyleLayers(record: Owner, generation: number): boolean {
    const map = this._access.getMap();
    const prepared = record.preparedStyle?.value;
    return (
      map !== null &&
      prepared !== undefined &&
      prepared.layerIds.every((layerId) => {
        const owned = record.resources.layers.get(layerId);
        return (
          owned?.owner === 'style' &&
          owned.generation === generation &&
          owned.handle === map.getLayer(layerId)
        );
      })
    );
  }

  install(record: Owner, operationRevision: number, generation: number): void {
    const map = this._access.getMap();
    const definition = record.definition;
    if (!map || definition.role !== 'overlay' || !isResourceOverlayService(definition)) {
      throw new Error('MapLibre overlay runtime is unavailable');
    }
    const style = map.style;
    const sameStyle = () =>
      this._access.getMap() === map &&
      this._access.getStyleGeneration() === generation &&
      map.style === style;
    const added: Array<{ kind: ResourceKind; id: string; resource: OwnedResource }> = [];
    const add = (kind: ResourceKind, id: string, mutate: () => void): void => {
      const getHandle = () => (kind === 'source' ? map.getSource(id) : map.getLayer(id));
      let handle: unknown;
      try {
        this._mutateResource(
          definition.id,
          kind,
          id,
          mutate,
          () => !sameStyle() || (handle = getHandle()) !== undefined,
        );
      } finally {
        // Native events can supersede this operation before addSource or addLayer returns.
        if (sameStyle()) {
          if (handle === undefined) handle = getHandle();
          if (handle !== undefined) {
            const resources =
              kind === 'source' ? record.resources.sources : record.resources.layers;
            const resource: OwnedResource = { generation, handle, owner: 'runtime' };
            resources.set(id, resource);
            added.push({ kind, id, resource });
          }
        }
      }
      this._access.assertCurrentOperation(record, operationRevision);
      this._access.assertStyleGeneration(generation);
      if (!sameStyle())
        throw new DOMException('MapLibre style generation was superseded', 'AbortError');
    };

    this._installing.add(record);
    try {
      for (const [sourceId, source] of Object.entries(definition.sources)) {
        this._access.assertCurrentOperation(record, operationRevision);
        this._access.assertStyleGeneration(generation);
        const existing = map.getSource(sourceId);
        const owned = record.resources.sources.get(sourceId);
        if (existing !== undefined) {
          if (owned?.generation === generation && owned.handle === existing) continue;
          throw this._phaseError(
            'source',
            `MapLibre overlay source "${sourceId}" collides with an unmanaged resource`,
          );
        }
        add('source', sourceId, () => map.addSource(sourceId, source));
      }

      for (const [index, layer] of definition.layers.entries()) {
        this._access.assertCurrentOperation(record, operationRevision);
        this._access.assertStyleGeneration(generation);
        const existing = map.getLayer(layer.id);
        const owned = record.resources.layers.get(layer.id);
        if (existing !== undefined) {
          if (owned?.generation === generation && owned.handle === existing) continue;
          throw this._phaseError(
            'layer',
            `MapLibre overlay layer "${layer.id}" collides with an unmanaged resource`,
          );
        }
        const beforeId = this._findFollowingManagedLayer(record, index, generation);
        add('layer', layer.id, () => map.addLayer(layer, beforeId));
      }
      record.resources.installed = {
        revision: record.definitionRevision,
        definition: {
          ...definition,
          sources: structuredClone(definition.sources),
          layers: structuredClone(definition.layers),
        },
      };
    } catch (error) {
      for (const { kind, id, resource } of added.reverse()) {
        try {
          if (!sameStyle()) break;
          this._removeOwnedResource(record, kind, id, {
            deleteWhen: 'removed',
            rollback: resource,
          });
        } catch {
          // _mutateResource records cleanup failures. Retain ownership for a later retry.
        }
      }
      throw error;
    } finally {
      this._installing.delete(record);
    }
  }

  async remove(
    record: Owner,
    operationRevision: number,
    definition = record.resources.installed?.definition,
  ): Promise<void> {
    if (this._installing.has(record)) await Promise.resolve();
    const map = this._access.getMap();
    if (!map) return;
    const assertCurrent = () => this._access.assertCurrentOperation(record, operationRevision);
    const orderedLayerIds = definition?.layers.map((layer) => layer.id) ?? [];
    const orderedLayers = new Set(orderedLayerIds);
    const remainingLayerIds = [...record.resources.layers.keys()].filter(
      (id) => !orderedLayers.has(id),
    );
    for (const layerId of [...remainingLayerIds, ...orderedLayerIds].reverse()) {
      this._removeOwnedResource(record, 'layer', layerId, {
        assertCurrent,
        deleteWhen: 'always',
      });
    }

    const orderedSourceIds = Object.keys(definition?.sources ?? {});
    const orderedSources = new Set(orderedSourceIds);
    const remainingSourceIds = [...record.resources.sources.keys()].filter(
      (id) => !orderedSources.has(id),
    );
    for (const sourceId of [...remainingSourceIds, ...orderedSourceIds]) {
      this._removeOwnedResource(record, 'source', sourceId, {
        assertCurrent,
        deleteWhen: 'always',
      });
    }
    record.resources.installed = undefined;
  }

  private _findFollowingManagedLayer(
    targetRecord: Owner,
    targetLayerIndex: number,
    generation: number,
  ): string | undefined {
    const map = this._access.getMap();
    if (!map) return undefined;
    let reachedTarget = false;
    for (const record of this._access.records.values()) {
      reachedTarget ||= record === targetRecord;
      const { definition } = record;
      if (!reachedTarget || definition.role !== 'overlay' || record.resources.layers.size === 0) {
        continue;
      }
      let layers: readonly (string | maplibregl.LayerSpecification)[];
      if (isResourceOverlayService(definition)) {
        if (!record.state.active) continue;
        layers = definition.layers;
      } else {
        layers = record.preparedStyle?.value.layerIds ?? [];
      }
      const start = record === targetRecord ? targetLayerIndex + 1 : 0;
      for (let index = start; index < layers.length; index++) {
        const layer = layers[index];
        const id = typeof layer === 'string' ? layer : layer.id;
        const owned = record.resources.layers.get(id);
        if (owned?.generation === generation && owned.handle === map.getLayer(id)) return id;
      }
    }
    return undefined;
  }

  isInstalled(record: Owner, generation: number): boolean {
    const map = this._access.getMap();
    if (
      !map ||
      record.definition.role !== 'overlay' ||
      !isResourceOverlayService(record.definition) ||
      !record.resources.installed
    ) {
      return false;
    }
    const installed = record.resources.installed;
    if (installed.revision !== record.definitionRevision) {
      // Replacing a service with an equivalent definition preserves its MapLibre handles.
      if (JSON.stringify(installed.definition) !== JSON.stringify(record.definition)) return false;
      installed.revision = record.definitionRevision;
    }
    return (
      Object.keys(record.definition.sources).every((id) => {
        const owned = record.resources.sources.get(id);
        return owned?.generation === generation && owned.handle === map.getSource(id);
      }) &&
      record.definition.layers.every(({ id }) => {
        const owned = record.resources.layers.get(id);
        return owned?.generation === generation && owned.handle === map.getLayer(id);
      })
    );
  }

  private _mutateResource(
    serviceId: string,
    phase: ResourceKind,
    resourceId: string,
    mutate: () => void,
    verify: () => boolean,
  ): void {
    const context: MutationContext = { serviceId, phase };
    this._mutationContext = context;
    try {
      mutate();
      if (context.error) throw context.error;
      if (!verify()) {
        throw new Error(`MapLibre ${phase} mutation failed its postcondition for "${resourceId}"`);
      }
    } catch (value) {
      const error = value instanceof Error ? value : new Error(String(value));
      this._access.recordError(error, phase, serviceId);
      throw error;
    } finally {
      if (this._mutationContext === context) this._mutationContext = null;
    }
  }

  private _removeOwnedResource(
    record: Owner,
    kind: ResourceKind,
    id: string,
    options: {
      assertCurrent?: () => void;
      deleteWhen: 'always' | 'removed';
      phaseErrorServiceId?: boolean;
      rollback?: OwnedResource;
    },
  ): void {
    const map = this._access.getMap();
    if (!map) return;
    const ownedResources = kind === 'layer' ? record.resources.layers : record.resources.sources;
    const owned = ownedResources.get(id);
    if (!owned || owned.owner === 'style' || (options.rollback && options.rollback !== owned))
      return;
    options.assertCurrent?.();
    const current = kind === 'layer' ? map.getLayer(id) : map.getSource(id);
    if (current !== undefined && current !== owned.handle) {
      if (options.rollback) return;
      throw this._phaseError(
        kind,
        `MapLibre overlay ${kind} "${id}" is no longer manager-owned`,
        options.phaseErrorServiceId ? record.definition.id : undefined,
      );
    }
    if (current !== undefined) {
      this._mutateResource(
        record.definition.id,
        kind,
        id,
        () => {
          if (kind === 'layer') map.removeLayer(id);
          else map.removeSource(id);
        },
        () => (kind === 'layer' ? map.getLayer(id) : map.getSource(id)) === undefined,
      );
    }
    options.assertCurrent?.();
    if (
      ownedResources.get(id) === owned &&
      (options.deleteWhen === 'always' ||
        (kind === 'layer' ? map.getLayer(id) : map.getSource(id)) === undefined)
    ) {
      ownedResources.delete(id);
    }
  }

  clearStyle(record: Owner): void {
    for (const [id, owned] of record.resources.layers) {
      if (owned.owner === 'style') record.resources.layers.delete(id);
    }
    for (const [id, owned] of record.resources.sources) {
      if (owned.owner === 'style') record.resources.sources.delete(id);
    }
  }

  detachBeforeStyleChange(): void {
    const map = this._access.getMap();
    if (!map) return;
    const records = [...this._access.records.values()].filter(
      (record) => record.definition.role === 'overlay',
    );
    const layers: Array<{ record: Owner; id: string }> = [];
    for (const record of records) {
      const orderedIds =
        record.resources.installed?.definition.layers.map((layer) => layer.id) ?? [];
      const orderedLayers = new Set(orderedIds);
      for (const id of orderedIds) {
        if (record.resources.layers.has(id)) layers.push({ record, id });
      }
      for (const id of record.resources.layers.keys()) {
        if (!orderedLayers.has(id)) layers.push({ record, id });
      }
    }
    for (const { record, id } of layers.reverse()) {
      this._removeOwnedResource(record, 'layer', id, {
        deleteWhen: 'always',
        phaseErrorServiceId: true,
      });
    }

    for (const record of records) {
      for (const id of record.resources.sources.keys()) {
        this._removeOwnedResource(record, 'source', id, {
          deleteWhen: 'always',
          phaseErrorServiceId: true,
        });
      }
      record.resources.installed = undefined;
      this.clearStyle(record);
    }
  }

  adoptStyle(record: Owner, prepared: PreparedMapLibreOverlayStyle, generation: number): void {
    const map = this._access.getMap();
    if (!map)
      throw this._phaseError(
        'style',
        'MapLibre overlay runtime is unavailable',
        record.definition.id,
      );
    for (const id of prepared.sourceIds) {
      const handle = map.getSource(id);
      if (handle === undefined) {
        throw this._phaseError(
          'source',
          `MapLibre overlay source "${id}" was not composed`,
          record.definition.id,
        );
      }
      record.resources.sources.set(id, { generation, handle, owner: 'style' });
    }
    for (const id of prepared.layerIds) {
      const handle = map.getLayer(id);
      if (handle === undefined) {
        throw this._phaseError(
          'layer',
          `MapLibre overlay layer "${id}" was not composed`,
          record.definition.id,
        );
      }
      record.resources.layers.set(id, { generation, handle, owner: 'style' });
    }
  }

  findOwnedSource(sourceId: string, generation: number): Owner | undefined {
    const current = this._access.getMap()?.getSource(sourceId);
    if (current === undefined) return undefined;
    for (const record of this._access.records.values()) {
      const owned = record.resources.sources.get(sourceId);
      if (owned?.generation === generation && owned.handle === current) return record;
    }
    return undefined;
  }

  private _phaseError(
    phase: MapLibreServiceErrorEvent['phase'],
    message: string,
    serviceId?: string,
  ): Error {
    const error = new Error(message);
    this._access.recordError(error, phase, serviceId);
    return error;
  }
}
