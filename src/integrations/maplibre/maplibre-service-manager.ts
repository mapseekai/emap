import type * as maplibregl from 'maplibre-gl';
import {
  cloneService,
  isResourceOverlayService,
  isStyleOverlayService,
  validateService,
} from './service-definitions';
import {
  createStyleRequestResourceOwners,
  errorDetailStrings,
  findStyleResourceOwner,
  indexPreparedOverlayResources,
  type StyleRequestResourceOwners,
  wrapStyleTransformRequest,
} from './style-resource-owners';
import { EventDispatcher, type EventListener } from '../../shared/events';
import {
  createOverlayResourceState,
  MapLibreOverlayResources,
  type OverlayResourceOwner,
} from './overlay-resources';
import type {
  MapLibreIntegrationOptions,
  MapLibreOverlayResourceService,
  MapLibreOverlayStyleService,
  MapLibreService,
  MapLibreServiceChangeEvent,
  MapLibreServiceErrorEvent,
  MapLibreServiceEventMap,
  MapLibreServiceManager,
  MapLibreServiceState,
} from './maplibre-service';
import {
  composeMapLibreStyle,
  loadMapLibreOverlayStyle,
  loadMapLibreStyle,
  resolveStyleUrl,
  usesMapLibreProtocol,
  type MapLibreStyleFetch,
  type PreparedMapLibreOverlayStyle,
} from './maplibre-overlay-style';

/** Map services required by a standalone MapLibre manager. */
export interface MapLibreServiceHost {
  getCanvasContainer(): HTMLElement;
  getCRS(): string;
  reproject(crs: string): Promise<void>;
  getCenter(): [number, number];
  getZoom(): number;
  /** Publish the committed style’s native label source. */
  setGlyphs?(url: string | undefined): void;
  on(type: 'move' | 'resize' | 'crschange', listener: () => void): unknown;
  off(type: 'move' | 'resize' | 'crschange', listener: () => void): unknown;
}

/** Loads the MapLibre GL module used to create the underlying map. */
export type MapLibreModuleLoader = () => Promise<typeof import('maplibre-gl')>;

interface StylePreparation {
  definitionRevision: number;
  operationRevision: number;
  controller: AbortController;
  promise: Promise<PreparedMapLibreOverlayStyle>;
}

interface ServiceRecord extends OverlayResourceOwner {
  operationRevision: number;
  coordinatorLoadingRevision?: number;
  stylePreparation?: StylePreparation;
  removing?: boolean;
}

interface StyleRequest {
  revision: number;
  basemapId: string | null;
  definitionRevision?: number;
  style: string | maplibregl.StyleSpecification;
  nativeStyleRequest?: { url: string; parameters: maplibregl.RequestParameters };
  phase: 'initial' | 'switch' | 'recovery';
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
  settled: boolean;
  readyToApply: boolean;
  requiresProjection: boolean;
  failure?: Error;
  rollback?: {
    definition: MapLibreService;
    definitionRevision: number;
  };
  triggerServiceId?: string;
  preparedOverlays: readonly {
    record: ServiceRecord;
    prepared: PreparedMapLibreOverlayStyle;
    visible: boolean;
  }[];
  resourceOwners: StyleRequestResourceOwners;
  composedStyle?: maplibregl.StyleSpecification;
  bootstrapStyle?: boolean;
  reapplyAfterInitial?: boolean;
  followers?: StyleRequest[];
  forceEmptyStyleGeneration?: boolean;
  styleController?: AbortController;
  rollbackStyleOverlay?: {
    record: ServiceRecord;
    operationRevision: number;
    definition: MapLibreOverlayStyleService;
    definitionRevision: number;
    preparedStyle?: ServiceRecord['preparedStyle'];
    state: MapLibreServiceState;
  };
}

interface ReadyStyle {
  generation: number;
  requestRevision: number;
}

interface LastReadyBasemap {
  id: string;
  definitionRevision: number;
}

const EMPTY_STYLE: maplibregl.StyleSpecification = {
  version: 8,
  sources: {},
  layers: [],
};

const MAP_DEFAULTS = {
  attributionControl: false,
  maxPitch: 0,
  renderWorldCopies: true,
} as const;

function cloneError(error: Error | undefined): Error | undefined {
  if (!error) return undefined;
  const copy = new Error(error.message);
  copy.name = error.name;
  return copy;
}

function cloneState(state: MapLibreServiceState): MapLibreServiceState {
  return { ...state, error: cloneError(state.error) };
}

function toError(value: unknown): Error {
  return value instanceof Error || value instanceof DOMException ? value : new Error(String(value));
}

class MapLibreRequestAbort extends DOMException {
  constructor(message: string) {
    super(message, 'AbortError');
  }
}

function abortError(message: string): DOMException {
  return new MapLibreRequestAbort(message);
}

/** @internal */
export class MapLibreServiceManagerImpl extends EventDispatcher implements MapLibreServiceManager {
  private _registry = new Map<string, ServiceRecord>();
  private _definitionRevision = 0;
  private _styleRevision = 0;
  private _map: maplibregl.Map | null = null;
  private _mapPromise: Promise<maplibregl.Map> | null = null;
  private _projectionPromise: Promise<void> | null = null;
  private _initializationPromise: Promise<void> | null = null;
  private _container: HTMLElement | null = null;
  private _styleGeneration = 0;
  private _desiredRequest: StyleRequest | null = null;
  private _appliedRequest: StyleRequest | null = null;
  private _parsedRequest: StyleRequest | null = null;
  private _committedRequest: StyleRequest | null = null;
  private _readyStyle: ReadyStyle | null = null;
  private _detachingFailedStyle = false;
  private _styleLoadListener: {
    map: maplibregl.Map;
    listener: (event?: unknown) => void;
  } | null = null;
  private _lastReadyBasemap: LastReadyBasemap | null = null;
  private _destroyed = false;
  private _suspended = false;
  private _errorPhases = new WeakMap<Error, MapLibreServiceErrorEvent['phase']>();
  private _errorServiceIds = new WeakMap<Error, string>();
  private readonly _overlayResources = new MapLibreOverlayResources<ServiceRecord>({
    records: this._registry,
    getMap: () => this._map,
    getStyleGeneration: () => this._styleGeneration,
    assertCurrentOperation: (record, revision) => this._assertCurrentOperation(record, revision),
    assertStyleGeneration: (generation, nativeStyleIsCurrent) =>
      this._assertStyleGeneration(generation, nativeStyleIsCurrent),
    recordError: (error, phase, serviceId) => {
      this._errorPhases.set(error, phase);
      if (serviceId !== undefined) this._errorServiceIds.set(error, serviceId);
    },
  });
  private _reconciliationJobs = new WeakMap<
    ServiceRecord,
    { revision: number; promise: Promise<void> }
  >();
  private _reconciliationFailures = new WeakMap<
    ServiceRecord,
    { generation: number; error: Error }
  >();

  constructor(
    private _host: MapLibreServiceHost,
    private _options: MapLibreIntegrationOptions = {},
    private _loadMapLibre: MapLibreModuleLoader = () => import('maplibre-gl'),
    private _fetchStyle: MapLibreStyleFetch = globalThis.fetch.bind(globalThis),
  ) {
    super();
    for (const service of _options.services ?? []) this._register(service);
    if (_options.defaultBasemap !== undefined)
      this._validateDefaultBasemap(_options.defaultBasemap);
  }

  override on<K extends keyof MapLibreServiceEventMap>(
    type: K,
    listener: (event: { type: K } & MapLibreServiceEventMap[K]) => void,
  ): this;
  override on<T = Record<string, unknown>>(type: string, listener: EventListener<T>): this;
  override on(type: string, listener: EventListener): this {
    return super.on(type, listener);
  }

  override off<K extends keyof MapLibreServiceEventMap>(
    type: K,
    listener: (event: { type: K } & MapLibreServiceEventMap[K]) => void,
  ): this;
  override off<T = Record<string, unknown>>(type: string, listener: EventListener<T>): this;
  override off(type: string, listener: EventListener): this {
    return super.off(type, listener);
  }

  override once<K extends keyof MapLibreServiceEventMap>(
    type: K,
    listener: (event: { type: K } & MapLibreServiceEventMap[K]) => void,
  ): this;
  override once<T = Record<string, unknown>>(type: string, listener: EventListener<T>): this;
  override once(type: string, listener: EventListener): this {
    return super.once(type, listener);
  }

  override fire<K extends keyof MapLibreServiceEventMap>(
    type: K,
    data: MapLibreServiceEventMap[K],
  ): this;
  override fire<T = Record<string, unknown>>(type: string, data?: T): this;
  override fire(type: string, data?: Record<string, unknown>): this {
    if (type === 'error' && !Object.hasOwn(data ?? {}, 'phase')) {
      return super.fire('error', {
        phase: 'lifecycle',
        fatal: false,
        error: toError(data?.error),
      });
    }
    return super.fire(type, data);
  }

  async addService(service: MapLibreService): Promise<void> {
    const record = this._register(service);
    const operationRevision = record.operationRevision;
    this._emitChange(record.definition, 'add', record.state);
    this._assertCurrentOperation(record, operationRevision);
    if (record.definition.role === 'overlay' && record.state.active) {
      await this._startOverlayReconciliation(record, operationRevision);
    }
  }

  async updateService(id: string, service: MapLibreService): Promise<void> {
    const record = this._requireService(id);
    if (service.id !== id) throw new Error(`MapLibre service id must match "${id}"`);
    if (service.role !== record.definition.role)
      throw new Error('MapLibre service role cannot change');
    validateService(service, this._registry, id);
    if (
      record.definition.role === 'overlay' &&
      service.role === 'overlay' &&
      isStyleOverlayService(record.definition) !== isStyleOverlayService(service)
    ) {
      throw new Error('MapLibre overlay form cannot change');
    }
    if (
      record.definition.role === 'overlay' &&
      service.role === 'overlay' &&
      isStyleOverlayService(record.definition) &&
      isStyleOverlayService(service)
    ) {
      await this._replaceStyleOverlay(record, service);
      return;
    }

    const pendingReconciliation = this._reconciliationJobs.get(record)?.promise;
    const pendingInitialization = this._initializationPromise ?? undefined;
    record.operationRevision++;
    const previousDefinition = cloneService(record.definition);
    const previousDefinitionRevision = record.definitionRevision;
    const replacement: ServiceRecord = {
      definition: cloneService(service),
      state: {
        id,
        active: record.state.active,
        status: record.state.active ? 'idle' : record.state.status,
      },
      definitionRevision: ++this._definitionRevision,
      operationRevision: record.operationRevision,
      resources: createOverlayResourceState(record.resources),
    };
    this._registry.set(id, replacement);
    this._emitChange(replacement.definition, 'update', replacement.state);
    this._assertCurrentOperation(replacement, replacement.operationRevision);
    if (replacement.definition.role === 'basemap' && replacement.state.active) {
      await this._requestBasemap(replacement, {
        rollback: {
          definition: previousDefinition,
          definitionRevision: previousDefinitionRevision,
        },
      });
    } else if (
      replacement.definition.role === 'overlay' &&
      replacement.state.active &&
      isResourceOverlayService(replacement.definition) &&
      previousDefinition.role === 'overlay' &&
      isResourceOverlayService(previousDefinition)
    ) {
      await this._updateActiveOverlay(
        replacement,
        previousDefinition,
        previousDefinitionRevision,
        replacement.operationRevision,
        pendingReconciliation,
        pendingInitialization,
      );
    }
  }
  private async _replaceStyleOverlay(
    record: ServiceRecord,
    service: MapLibreOverlayStyleService,
  ): Promise<void> {
    const previousDefinition = cloneService(record.definition);
    const previousDefinitionRevision = record.definitionRevision;
    const previousPrepared = record.preparedStyle;
    const previousState = cloneState(record.state);
    record.operationRevision++;
    const operationRevision = record.operationRevision;
    this._abortStylePreparation(record);
    record.definition = cloneService(service);
    record.definitionRevision = ++this._definitionRevision;
    record.preparedStyle = undefined;
    record.state = {
      id: record.definition.id,
      active: previousState.active,
      status: previousState.active ? 'idle' : previousState.status,
    };
    this._emitChange(record.definition, 'update', record.state);
    if (!record.state.active) return;
    let preparingStyle = false;
    try {
      this._setStatus(record, operationRevision, 'loading');
      preparingStyle = true;
      await this._prepareStyleOverlay(record, operationRevision);
      preparingStyle = false;
      await this._requestCompositeStyle(record, false, {
        record,
        operationRevision,
        definition: previousDefinition as MapLibreOverlayStyleService,
        definitionRevision: previousDefinitionRevision,
        preparedStyle: previousPrepared,
        state: previousState,
      });
      this._setStatus(record, operationRevision, 'ready');
    } catch (value) {
      this._assertCurrentOperation(record, operationRevision);
      const rollbackRevision = ++record.operationRevision;
      record.definition = previousDefinition;
      record.definitionRevision = previousDefinitionRevision;
      record.preparedStyle = previousPrepared;
      record.state = previousState;
      const desiredRequest = this._desiredRequest;
      const preparationError = preparingStyle ? toError(value) : undefined;
      if (preparationError && preparationError.name !== 'AbortError') {
        this._errorPhases.set(preparationError, 'style');
        this._emitFatalError(record.definition.id, preparationError);
      }
      if (!this._isCurrentOperation(record, rollbackRevision)) throw value;
      this._emitChange(record.definition, 'update', record.state);
      if (
        this._desiredRequest === desiredRequest &&
        this._isCurrentOperation(record, rollbackRevision)
      ) {
        await this._requestCompositeStyle(record);
      }
      throw value;
    }
  }

  async removeService(id: string): Promise<void> {
    const record = this._requireService(id);
    if (
      record.definition.role === 'basemap' &&
      (record.state.active || this._desiredRequest?.basemapId === id)
    ) {
      await this.setBasemap(null);
      if (this._registry.get(id) !== record) {
        throw abortError(`MapLibre service "${id}" request was superseded`);
      }
    }
    if (record.definition.role === 'overlay' && isStyleOverlayService(record.definition)) {
      record.operationRevision++;
      const operationRevision = record.operationRevision;
      this._abortStylePreparation(record);
      record.removing = true;
      record.state = { id: record.definition.id, active: false, status: 'idle' };
      this._syncVisibility();
      const hasPendingStyleOwnership = [
        this._desiredRequest,
        this._appliedRequest,
        this._parsedRequest,
      ].some((request) =>
        request?.preparedOverlays.some(({ record: candidate }) => candidate === record),
      );
      if (
        (this._map && (record.preparedStyle || record.resources.layers.size > 0)) ||
        hasPendingStyleOwnership
      ) {
        try {
          await this._requestCompositeStyle(
            record,
            this._map !== null && (this._readyStyle !== null || hasPendingStyleOwnership),
          );
        } catch (error) {
          record.removing = false;
          this._handleTransitionFailure(record, operationRevision, error);
        }
      }
      this._assertCurrentOperation(record, operationRevision);
      this._overlayResources.clearStyle(record);
      this._registry.delete(id);
      this._emitChange(record.definition, 'remove');
      this._syncVisibility();
      return;
    }
    this._setActive(record, false);
    const operationRevision = record.operationRevision;
    this._syncVisibility();
    if (record.definition.role === 'overlay' && this._map) {
      try {
        await this._overlayResources.remove(record, operationRevision);
        this._assertCurrentOperation(record, operationRevision);
      } catch (value) {
        this._handleTransitionFailure(record, operationRevision, value);
      }
    }
    this._assertCurrentOperation(record, operationRevision);
    this._registry.delete(id);
    this._emitChange(record.definition, 'remove');
    this._syncVisibility();
  }

  async setBasemap(id: string | null): Promise<void> {
    const next = id === null ? undefined : this._requireBasemap(id);
    const current = this._activeBasemap();
    const desired = this._desiredRequest;
    if (desired?.basemapId === id && !desired.failure) {
      if (!desired.settled) await desired.promise;
      return;
    } else if (!desired && current?.definition.id === next?.definition.id) {
      return;
    }
    await this._requestBasemap(next);
  }

  private _requestBasemap(
    next: ServiceRecord | undefined,
    options: {
      rollback?: { definition: MapLibreService; definitionRevision: number };
      phase?: StyleRequest['phase'];
    } = {},
  ): Promise<void> {
    const previous = this._desiredRequest;
    const current = this._activeBasemap();
    const request = this._createStyleRequest(
      next?.definition.id ?? null,
      next?.definition.role === 'basemap' ? next.definition.style : EMPTY_STYLE,
      options.phase ?? (this._map || this._mapPromise ? 'switch' : 'initial'),
      next?.definitionRevision,
      options.rollback,
      next !== undefined && current !== next,
    );
    this._desiredRequest = request;
    if (previous && previous !== request) {
      this._rejectStyleRequest(previous, abortError('MapLibre basemap request was superseded'));
    }

    if (current && current !== next) this._setActive(current, false);
    if (next) {
      next.operationRevision++;
      next.state = {
        id: next.definition.id,
        active: true,
        status: 'loading',
      };
    }

    if (current && current !== next) {
      this._emitChange(current.definition, 'basemap', current.state);
      if (this._desiredRequest !== request) return request.promise;
    }
    if (next) {
      this._emitChange(next.definition, 'basemap', next.state);
      if (this._desiredRequest !== request) return request.promise;
    }

    if (!next && !this._hasActiveOverlay()) {
      this._host.setGlyphs?.(undefined);
      this._readyStyle = null;
      this._committedRequest = null;
      this._lastReadyBasemap = null;
      this._resolveStyleRequest(request);
      this._syncVisibility();
      return request.promise;
    }

    this._prepareStyleRequest(request);
    return request.promise;
  }

  private _createStyleRequest(
    basemapId: string | null,
    style: string | maplibregl.StyleSpecification,
    phase: StyleRequest['phase'],
    definitionRevision?: number,
    rollback?: StyleRequest['rollback'],
    requiresProjection = true,
  ): StyleRequest {
    let resolvePromise!: () => void;
    let rejectPromise!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    // Style failure handlers publish state and events even for requests with no awaiting caller.
    void promise.catch(() => undefined);
    return {
      resourceOwners: createStyleRequestResourceOwners(),
      revision: ++this._styleRevision,
      basemapId,
      preparedOverlays: [],
      definitionRevision,
      style: typeof style === 'string' ? style : structuredClone(style),
      phase,
      promise,
      resolve: resolvePromise,
      reject: rejectPromise,
      settled: false,
      readyToApply: false,
      requiresProjection,
      rollback,
    };
  }

  private _resolveStyleRequest(request: StyleRequest): void {
    if (request.settled) return;
    request.settled = true;
    request.resolve();
    for (const follower of request.followers ?? []) this._resolveStyleRequest(follower);
  }
  private _rejectStyleRequest(request: StyleRequest, error: Error): void {
    if (request.settled) return;
    request.styleController?.abort(error);
    request.settled = true;
    request.failure = error;
    request.reject(error);
    for (const follower of request.followers ?? []) this._rejectStyleRequest(follower, error);
  }
  private _abortStylePreparation(record: ServiceRecord): void {
    record.stylePreparation?.controller.abort(
      abortError(`MapLibre service "${record.definition.id}" request was superseded`),
    );
  }

  private async _prepareStyleOverlay(
    record: ServiceRecord,
    operationRevision: number,
  ): Promise<PreparedMapLibreOverlayStyle> {
    if (record.definition.role !== 'overlay' || !isStyleOverlayService(record.definition)) {
      throw abortError(`MapLibre service "${record.definition.id}" is not a style overlay`);
    }
    if (record.preparedStyle?.definitionRevision === record.definitionRevision) {
      return record.preparedStyle.value;
    }
    const existing = record.stylePreparation;
    if (
      existing &&
      existing.definitionRevision === record.definitionRevision &&
      existing.operationRevision === operationRevision
    ) {
      return existing.promise;
    }
    this._abortStylePreparation(record);
    const controller = new AbortController();
    const preparation: StylePreparation = {
      definitionRevision: record.definitionRevision,
      operationRevision,
      controller,
      promise: Promise.resolve(undefined as never),
    };
    preparation.promise = loadMapLibreOverlayStyle(record.definition, {
      signal: controller.signal,
      transformRequest: this._options.mapOptions?.transformRequest ?? undefined,
      validateStyle: this._options.mapOptions?.validateStyle,
      fetch: this._fetchStyle,
      timeoutMs: 30_000,
    })
      .then((prepared) => {
        this._assertCurrentOperation(record, operationRevision);
        if (record.definitionRevision !== preparation.definitionRevision) {
          throw abortError(`MapLibre service "${record.definition.id}" request was superseded`);
        }
        record.preparedStyle = { definitionRevision: record.definitionRevision, value: prepared };
        return prepared;
      })
      .finally(() => {
        if (record.stylePreparation === preparation) record.stylePreparation = undefined;
      });
    record.stylePreparation = preparation;
    return preparation.promise;
  }

  private async _prepareCompositeOverlays(): Promise<StyleRequest['preparedOverlays']> {
    const preparedOverlays: Array<StyleRequest['preparedOverlays'][number]> = [];
    for (const record of this._registry.values()) {
      if (
        record.removing ||
        record.definition.role !== 'overlay' ||
        !isStyleOverlayService(record.definition) ||
        (!record.state.active && !record.preparedStyle)
      ) {
        continue;
      }
      const prepared =
        record.preparedStyle?.definitionRevision === record.definitionRevision
          ? record.preparedStyle.value
          : record.state.active
            ? await this._prepareStyleOverlay(record, record.operationRevision)
            : record.preparedStyle?.value;
      if (!prepared) continue;
      preparedOverlays.push({ record, prepared, visible: record.state.active });
    }
    return preparedOverlays;
  }

  private _requestCompositeStyle(
    triggerRecord: ServiceRecord,
    forceEmptyStyleGeneration = false,
    rollbackStyleOverlay?: StyleRequest['rollbackStyleOverlay'],
  ): Promise<void> {
    const existing = this._desiredRequest;
    const preparedTrigger = existing?.preparedOverlays.find(
      ({ record }) => record === triggerRecord,
    );
    if (
      existing?.triggerServiceId &&
      !existing.settled &&
      !this._appliedRequest &&
      !this._parsedRequest &&
      !triggerRecord.removing &&
      this._registry.get(triggerRecord.definition.id) === triggerRecord &&
      preparedTrigger?.visible === triggerRecord.state.active &&
      triggerRecord.preparedStyle?.definitionRevision === triggerRecord.definitionRevision &&
      triggerRecord.preparedStyle.value === preparedTrigger.prepared
    ) {
      return existing.promise;
    }
    const previous = this._desiredRequest;
    const basemap = this._activeBasemap();
    const request = this._createStyleRequest(
      basemap?.definition.id ?? null,
      basemap?.definition.role === 'basemap' ? basemap.definition.style : EMPTY_STYLE,
      this._map || this._mapPromise ? 'switch' : 'initial',
      basemap?.definitionRevision,
      undefined,
      true,
    );
    request.triggerServiceId = triggerRecord.definition.id;
    request.forceEmptyStyleGeneration = forceEmptyStyleGeneration;
    request.rollbackStyleOverlay = rollbackStyleOverlay;
    if (previous?.triggerServiceId && !this._map && this._mapPromise) {
      request.reapplyAfterInitial = true;
    }
    this._desiredRequest = request;
    if (previous && previous !== request) {
      if (previous.triggerServiceId) {
        request.followers = [...(request.followers ?? []), previous];
      } else {
        this._rejectStyleRequest(
          previous,
          abortError('MapLibre composite style request was superseded'),
        );
      }
    }
    if (!request.forceEmptyStyleGeneration && !this._hasActiveService()) {
      this._host.setGlyphs?.(undefined);
      this._resolveStyleRequest(request);
      return request.promise;
    }
    this._prepareStyleRequest(request);
    return request.promise;
  }

  private _prepareStyleRequest(request: StyleRequest): void {
    const hasActiveStyleOverlay = [...this._registry.values()].some(
      (record) =>
        !record.removing &&
        record.definition.role === 'overlay' &&
        isStyleOverlayService(record.definition) &&
        (record.state.active || record.preparedStyle !== undefined),
    );
    // Resolve relative glyphs against the final HTTP response, including redirects.
    const resolveHostedGlyphs =
      this._host.setGlyphs &&
      typeof request.style === 'string' &&
      !usesMapLibreProtocol(request.style);
    if (!hasActiveStyleOverlay && !resolveHostedGlyphs) {
      if (
        this._map &&
        (!request.requiresProjection ||
          (this._isWebMercator(this._host.getCRS()) && !this._projectionPromise))
      ) {
        request.readyToApply = true;
        this._startDesiredStyleIfIdle();
        return;
      }
      void (async () => {
        try {
          if (request.requiresProjection) await this._ensureWebMercator();
          if (this._desiredRequest !== request) return;
          request.readyToApply = true;
          await this._ensureMap();
          if (this._desiredRequest !== request) return;
          this._startDesiredStyleIfIdle();
        } catch (value) {
          const error = toError(value);
          if (this._desiredRequest !== request || request.settled) return;
          this._handleDesiredSetupFailure(request, error);
        }
      })();
      return;
    }
    void (async () => {
      let failedServiceId: string | undefined;
      try {
        request.preparedOverlays = await this._prepareCompositeOverlays();
        if (this._desiredRequest !== request) return;
        if (typeof request.style === 'string') {
          const controller = new AbortController();
          request.styleController = controller;
          try {
            const url = request.style;
            request.style = await loadMapLibreStyle(
              url,
              {
                signal: controller.signal,
                transformRequest: this._options.mapOptions?.transformRequest ?? undefined,
                validateStyle: this._options.mapOptions?.validateStyle,
                fetch: this._fetchStyle,
                timeoutMs: 30_000,
              },
              hasActiveStyleOverlay
                ? undefined
                : (parameters) => {
                    request.nativeStyleRequest = { url, parameters };
                    return url;
                  },
            );
          } catch (error) {
            failedServiceId = request.basemapId ?? undefined;
            throw error;
          } finally {
            if (request.styleController === controller) request.styleController = undefined;
          }
        }
        if (request.requiresProjection) await this._ensureWebMercator();
        if (this._desiredRequest !== request) return;
        const baseStyle = request.style;
        if (typeof baseStyle !== 'string') {
          request.resourceOwners = indexPreparedOverlayResources(
            request.preparedOverlays,
            request.basemapId,
            baseStyle,
          );
          if (request.preparedOverlays.length) {
            request.composedStyle = composeMapLibreStyle(
              baseStyle,
              request.preparedOverlays.map(({ prepared, visible }) => ({ prepared, visible })),
            );
          }
        }
        request.readyToApply = true;
        await this._ensureMap();
        if (this._desiredRequest !== request) return;
        this._startDesiredStyleIfIdle();
      } catch (value) {
        const error = toError(value);
        this._errorPhases.set(error, 'style');
        if (this._desiredRequest !== request || request.settled) return;
        this._handleDesiredSetupFailure(request, error, failedServiceId);
      }
    })();
  }

  async setOverlayVisibility(id: string, visible: boolean): Promise<void> {
    const record = this._requireService(id);
    if (record.definition.role !== 'overlay') {
      throw new Error(`MapLibre service "${id}" is not an overlay`);
    }
    if (record.state.active === visible) {
      const job = this._reconciliationJobs.get(record);
      if (visible && job?.revision === record.operationRevision) await job.promise;
      return;
    }
    this._setActive(record, visible);
    const operationRevision = record.operationRevision;
    this._emitChange(record.definition, 'visibility', record.state);
    this._assertCurrentOperation(record, operationRevision);
    if (isStyleOverlayService(record.definition)) {
      if (this._canFastSetStyleOverlayVisibility(record)) {
        this._setStatus(record, operationRevision, 'loading');
        this._overlayResources.setStyleVisibility(record, visible, operationRevision);
        this._setStatus(record, operationRevision, 'ready');
        this._syncVisibility();
        return;
      }
      if (!record.preparedStyle || !this._map) {
        if (visible) await this._startOverlayReconciliation(record, operationRevision);
        else this._syncVisibility();
        return;
      }
      this._setStatus(record, operationRevision, 'loading');
      await this._requestCompositeStyle(record);
      this._assertCurrentOperation(record, operationRevision);
      this._setStatus(record, operationRevision, 'ready');
      this._syncVisibility();
      return;
    }
    if (visible) {
      await this._startOverlayReconciliation(record, operationRevision);
    } else {
      this._syncVisibility();
      try {
        this._setStatus(record, operationRevision, 'loading');
        if (this._map) {
          await this._overlayResources.remove(record, operationRevision);
          this._assertCurrentOperation(record, operationRevision);
        }
        this._setStatus(record, operationRevision, 'ready');
        this._syncVisibility();
      } catch (error) {
        this._handleTransitionFailure(record, operationRevision, error);
      }
    }
  }

  private _canFastSetStyleOverlayVisibility(record: ServiceRecord): boolean {
    const ready = this._readyStyle;
    return (
      ready !== null &&
      this._appliedRequest === null &&
      this._parsedRequest === null &&
      ready.requestRevision === this._desiredRequest?.revision &&
      this._overlayResources.hasStyleLayers(record, ready.generation)
    );
  }

  getServices(): readonly MapLibreService[] {
    return [...this._registry.values()].map((record) => cloneService(record.definition));
  }

  getServiceState(id: string): MapLibreServiceState | undefined {
    const record = this._registry.get(id);
    return record ? cloneState(record.state) : undefined;
  }

  getMapLibreMap(): maplibregl.Map | null {
    return this._map;
  }

  /** @internal */
  initialize(): Promise<void> {
    if (!this._initializationPromise) {
      const initialRecords = new Map<ServiceRecord, number>();
      for (const record of this._registry.values()) {
        if (record.definition.role === 'overlay' && record.state.active) {
          initialRecords.set(record, record.operationRevision);
        }
      }
      const initialization = Promise.resolve().then(() => this._initialize(initialRecords));
      this._initializationPromise = initialization;
      void initialization.catch(() => {
        if (this._initializationPromise === initialization) this._initializationPromise = null;
      });
    }
    return this._initializationPromise;
  }

  private async _initialize(initialRecords: ReadonlyMap<ServiceRecord, number>): Promise<void> {
    const defaultBasemap =
      this._options.defaultBasemap === undefined
        ? undefined
        : this._requireBasemap(this._options.defaultBasemap);
    if (initialRecords.size === 0 && !defaultBasemap) return;
    if (this._desiredRequest?.settled && this._desiredRequest.failure && !this._map) {
      this._desiredRequest = null;
    }
    try {
      if (defaultBasemap) {
        await this._requestBasemap(defaultBasemap, { phase: 'initial' });
      } else {
        await this._ensureWebMercator();
        await this._ensureStableStyleForRuntime();
      }
    } catch (value) {
      const error = toError(value);
      if (error instanceof MapLibreRequestAbort) throw error;
      for (const [record, operationRevision] of initialRecords) {
        if (record.state.active) this._publishTransitionFailure(record, operationRevision, error);
      }
      if (this._errorPhases.get(error) === 'style' && !this._map) {
        try {
          this._resetRuntime();
        } catch {
          // Report the original setup failure after the remaining runtime state is cleared.
        }
      }
      throw error;
    }
    const generation = this._readyStyle?.generation;
    if (generation === undefined) throw new Error('MapLibre style readiness is unavailable');
    await this._reconcileVisibleOverlays(generation, true, initialRecords);
    this._syncVisibility();
  }

  /** @internal */
  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    for (const record of this._registry.values()) {
      record.operationRevision++;
      this._abortStylePreparation(record);
    }
    const destroyedError = abortError('MapLibre service manager was destroyed');
    if (this._desiredRequest) this._rejectStyleRequest(this._desiredRequest, destroyedError);
    if (this._appliedRequest) this._rejectStyleRequest(this._appliedRequest, destroyedError);

    let teardownError: Error | undefined;
    try {
      this._teardownRuntime();
    } catch (value) {
      teardownError = toError(value);
    }
    this._desiredRequest = null;
    this._appliedRequest = null;
    this._parsedRequest = null;
    this._committedRequest = null;
    this._readyStyle = null;
    this._host.setGlyphs?.(undefined);
    if (teardownError) throw teardownError;
  }

  private _register(service: MapLibreService): ServiceRecord {
    validateService(service, this._registry);
    if (this._registry.has(service.id)) {
      throw new Error(`MapLibre service "${service.id}" already exists`);
    }
    const definition = cloneService(service);
    const record: ServiceRecord = {
      definition,
      state: {
        id: definition.id,
        active: definition.role === 'overlay' && definition.visible === true,
        status: 'idle',
      },
      definitionRevision: ++this._definitionRevision,
      operationRevision: 0,
      resources: createOverlayResourceState(),
    };
    this._registry.set(definition.id, record);
    return record;
  }

  private _validateDefaultBasemap(id: string): void {
    const record = this._registry.get(id);
    if (!record) throw new Error(`MapLibre default basemap "${id}" does not exist`);
    if (record.definition.role !== 'basemap') {
      throw new Error(`MapLibre default basemap "${id}" is not a basemap`);
    }
  }

  private _requireService(id: string): ServiceRecord {
    const record = this._registry.get(id);
    if (!record) throw new Error(`MapLibre service "${id}" does not exist`);
    return record;
  }

  private _requireBasemap(id: string): ServiceRecord {
    const record = this._requireService(id);
    if (record.definition.role !== 'basemap') {
      throw new Error(`MapLibre service "${id}" is not a basemap`);
    }
    return record;
  }

  private _activeBasemap(): ServiceRecord | undefined {
    return [...this._registry.values()].find(
      (record) => record.definition.role === 'basemap' && record.state.active,
    );
  }

  private _setActive(record: ServiceRecord, active: boolean): void {
    record.operationRevision++;
    record.state = { id: record.definition.id, active, status: 'idle' };
  }

  private _startOverlayReconciliation(
    record: ServiceRecord,
    operationRevision: number,
    ensureProjection = true,
  ): Promise<void> {
    const existing = this._reconciliationJobs.get(record);
    if (existing?.revision === operationRevision) return existing.promise;
    const job = {
      revision: operationRevision,
      promise: Promise.resolve(),
    };
    if (this._desiredRequest?.settled && this._desiredRequest.failure && !this._map) {
      this._desiredRequest = null;
    }
    job.promise = (async () => {
      try {
        this._setStatus(record, operationRevision, 'loading');
        if (ensureProjection) {
          await this._ensureWebMercator();
          this._assertCurrentOperation(record, operationRevision);
        }
        if (record.definition.role === 'overlay' && isStyleOverlayService(record.definition)) {
          try {
            await this._prepareStyleOverlay(record, operationRevision);
          } catch (value) {
            const error = toError(value);
            if (!(error instanceof MapLibreRequestAbort)) this._errorPhases.set(error, 'style');
            throw error;
          }
          this._assertCurrentOperation(record, operationRevision);
          await this._requestCompositeStyle(record);
          if (!this._isCurrentOperation(record, operationRevision)) return;
          if (record.state.status === 'loading')
            this._setStatus(record, operationRevision, 'ready');
          this._syncVisibility();
          return;
        }
        await this._withStableStyleGeneration(record, operationRevision, async (generation) => {
          const failure = this._reconciliationFailures.get(record);
          if (failure?.generation === generation) {
            this._reconciliationFailures.delete(record);
            throw failure.error;
          }
          if (this._overlayResources.isInstalled(record, generation)) return;
          await this._reconcileOverlayForGeneration(record, operationRevision, generation);
          this._assertCurrentOperation(record, operationRevision);
        });
        this._assertCurrentOperation(record, operationRevision);
        if (record.state.status !== 'loading') return;
        this._setStatus(record, operationRevision, 'ready');
        this._syncVisibility();
      } catch (error) {
        this._handleTransitionFailure(record, operationRevision, error);
      } finally {
        if (this._reconciliationJobs.get(record) === job) {
          this._reconciliationJobs.delete(record);
        }
      }
    })();
    this._reconciliationJobs.set(record, job);
    return job.promise;
  }

  private async _updateActiveOverlay(
    record: ServiceRecord,
    previousDefinition: MapLibreOverlayResourceService,
    previousDefinitionRevision: number,
    operationRevision: number,
    pendingReconciliation?: Promise<void>,
    pendingInitialization?: Promise<void>,
  ): Promise<void> {
    try {
      this._setStatus(record, operationRevision, 'loading');
      if (pendingReconciliation) {
        try {
          await pendingReconciliation;
        } catch (value) {
          if (!(value instanceof MapLibreRequestAbort)) throw value;
        }
        this._assertCurrentOperation(record, operationRevision);
      } else if (pendingInitialization) {
        try {
          await pendingInitialization;
        } catch (value) {
          // A ready style remains usable if another overlay failed during initialization.
          const styleReady =
            this._readyStyle && this._readyStyle.requestRevision === this._desiredRequest?.revision;
          if (!styleReady && !(value instanceof MapLibreRequestAbort)) throw value;
        }
        this._assertCurrentOperation(record, operationRevision);
      }
      if (!this._map && !this._mapPromise) {
        await this._ensureWebMercator();
        this._assertCurrentOperation(record, operationRevision);
      }
      await this._withStableStyleGeneration(record, operationRevision, async (generation) => {
        if (this._overlayResources.isInstalled(record, generation)) return;
        await this._overlayResources.remove(record, operationRevision, previousDefinition);
        this._assertCurrentOperation(record, operationRevision);
        await this._reconcileOverlayForGeneration(record, operationRevision, generation);
      });
      this._setStatus(record, operationRevision, 'ready');
    } catch (error) {
      const originalError = toError(error);
      if (
        !(originalError instanceof MapLibreRequestAbort) &&
        this._isCurrentOperation(record, operationRevision)
      ) {
        this._emitFatalError(record.definition.id, originalError);
        this._assertCurrentOperation(record, operationRevision);
        record.state = {
          id: record.definition.id,
          active: true,
          status: 'error',
          error: originalError,
        };
        this._emitChange(record.definition, 'status', record.state);
        this._assertCurrentOperation(record, operationRevision);
        record.definition = cloneService(previousDefinition);
        record.definitionRevision = previousDefinitionRevision;
        this._emitChange(record.definition, 'update', record.state);
        this._assertCurrentOperation(record, operationRevision);
        try {
          this._setStatus(record, operationRevision, 'loading');
          await this._withStableStyleGeneration(record, operationRevision, async (generation) => {
            await this._overlayResources.remove(record, operationRevision);
            await this._reconcileOverlayForGeneration(record, operationRevision, generation);
          });
        } catch (rollbackValue) {
          const rollbackError = toError(rollbackValue);
          if (!this._isCurrentOperation(record, operationRevision)) {
            throw abortError(`MapLibre service "${record.definition.id}" request was superseded`);
          }
          record.state = {
            id: record.definition.id,
            active: true,
            status: 'error',
            error: rollbackError,
          };
          this._emitChange(record.definition, 'status', record.state);
          this._assertCurrentOperation(record, operationRevision);
          this._emitFatalError(record.definition.id, rollbackError);
          throw originalError;
        }
        this._setStatus(record, operationRevision, 'ready');
        throw originalError;
      }
      this._handleTransitionFailure(record, operationRevision, originalError);
    }
  }

  private async _reconcileVisibleOverlays(
    generation: number,
    publishStatus = false,
    candidates?: ReadonlyMap<ServiceRecord, number>,
  ): Promise<void> {
    const records =
      candidates ??
      new Map(
        [...this._registry.values()].map((record) => [record, record.operationRevision] as const),
      );
    let firstError: Error | undefined;
    for (const [record, operationRevision] of records) {
      if (!this._isCurrentOperation(record, operationRevision)) continue;
      if (record.definition.role !== 'overlay' || !record.state.active) continue;
      try {
        if (publishStatus) {
          await this._startOverlayReconciliation(record, operationRevision, false);
          continue;
        }
        await this._reconcileOverlayForGeneration(record, operationRevision, generation);
        this._assertCurrentOperation(record, operationRevision);
      } catch (value) {
        const error = toError(value);
        if (error instanceof MapLibreRequestAbort || !record.state.active) continue;
        if (this._publishTransitionFailure(record, operationRevision, error)) firstError ??= error;
      }
    }
    if (publishStatus && firstError) throw firstError;
  }

  private async _reconcileOverlayForGeneration(
    record: ServiceRecord,
    operationRevision: number,
    generation: number,
  ): Promise<void> {
    this._assertCurrentOperation(record, operationRevision);
    if (
      !record.state.active ||
      record.definition.role !== 'overlay' ||
      !isResourceOverlayService(record.definition)
    ) {
      throw abortError(`MapLibre service "${record.definition.id}" request was superseded`);
    }
    this._assertStyleGeneration(generation);
    this._overlayResources.install(record, operationRevision, generation);
  }

  private _ensureWebMercator(): Promise<void> {
    if (this._destroyed) {
      return Promise.reject(abortError('MapLibre service manager was destroyed'));
    }
    if (this._projectionPromise) return this._projectionPromise;
    const projection = (async () => {
      const wasSuspended = this._suspended || !this._isWebMercator(this._host.getCRS());
      if (!this._isWebMercator(this._host.getCRS())) {
        await this._host.reproject('webmercator');
        if (this._destroyed) throw abortError('MapLibre service manager was destroyed');
      }
      this._suspended = !this._isWebMercator(this._host.getCRS());
      if (wasSuspended && !this._suspended && this._map && this._hasActiveService()) {
        this._map.resize();
        this._syncCamera();
      }
    })();
    this._projectionPromise = projection;
    const clearProjection = (): void => {
      if (this._projectionPromise === projection) this._projectionPromise = null;
    };
    void projection.then(clearProjection, clearProjection);
    return projection;
  }

  private _teardownRuntime(): void {
    let firstError: Error | undefined;
    const attempt = (action: () => void): void => {
      try {
        action();
      } catch (value) {
        firstError ??= toError(value);
      }
    };
    attempt(() => this._host.off('move', this._handleMove));
    attempt(() => this._host.off('resize', this._handleResize));
    attempt(() => this._host.off('crschange', this._handleCrsChange));
    attempt(() => this._detachStyleLoadListener());
    const map = this._map;
    if (map) {
      attempt(() => map.off('error', this._handleMapError));
      attempt(() => map.remove());
    }
    attempt(() => this._container?.remove());
    this._container = null;
    this._map = null;
    this._mapPromise = null;
    if (firstError) throw firstError;
  }

  private _resetRuntime(): void {
    for (const record of this._registry.values()) {
      if (!record.stylePreparation) continue;
      record.operationRevision++;
      this._abortStylePreparation(record);
    }
    let teardownError: Error | undefined;
    try {
      this._teardownRuntime();
    } catch (value) {
      teardownError = toError(value);
    }
    this._appliedRequest = null;
    this._parsedRequest = null;
    this._committedRequest = null;
    this._readyStyle = null;
    this._overlayResources.reset();
    if (teardownError) throw teardownError;
  }

  private async _ensureMap(): Promise<maplibregl.Map> {
    if (this._map) return this._map;
    if (this._mapPromise) return this._mapPromise;
    const mapPromise = (async () => {
      const maplibre = await this._loadMapLibre();
      if (this._destroyed) throw abortError('MapLibre service manager was destroyed');
      if (!this._hasActiveService()) {
        throw abortError('MapLibre runtime request was superseded');
      }
      const request = this._desiredRequest;
      if (!request || request.settled) {
        throw abortError('MapLibre style request was superseded');
      }

      try {
        const canvasContainer = this._host.getCanvasContainer();
        const container = document.createElement('div');
        container.classList.add('emap-maplibre', 'emap-basemap');
        container.style.position = 'absolute';
        container.style.inset = '0';
        container.style.zIndex = '0';
        container.style.pointerEvents = 'none';
        const firstCanvas = [...canvasContainer.children].find(
          (child): child is HTMLCanvasElement => child instanceof HTMLCanvasElement,
        );
        this._container = container;
        canvasContainer.insertBefore(container, firstCanvas ?? canvasContainer.firstChild);

        const generation = ++this._styleGeneration;
        this._readyStyle = null;
        this._parsedRequest = null;
        this._appliedRequest = request;
        request.bootstrapStyle = !request.readyToApply && !request.reapplyAfterInitial;
        const style =
          request.bootstrapStyle || request.reapplyAfterInitial
            ? structuredClone(EMPTY_STYLE)
            : (request.composedStyle ?? request.style);
        const transformRequest = wrapStyleTransformRequest(
          this._options.mapOptions?.transformRequest,
          () => this._currentStyleRequests(),
        );
        const map = new maplibre.Map({
          ...MAP_DEFAULTS,
          ...this._options.mapOptions,
          transformRequest,
          container,
          style,
          center: this._host.getCenter(),
          zoom: this._host.getZoom(),
          interactive: false,
        });
        this._map = map;
        this._attachStyleLoadListener(map, request, generation);
        map.on('error', this._handleMapError);
        this._host.on('move', this._handleMove);
        this._host.on('resize', this._handleResize);
        this._host.on('crschange', this._handleCrsChange);
        this._syncVisibility();
        return map;
      } catch (value) {
        const error = toError(value);
        try {
          this._teardownRuntime();
        } catch {
          // All cleanup was attempted. The original setup error takes precedence.
        }
        if (this._appliedRequest === request) this._appliedRequest = null;
        this._readyStyle = null;
        const latest = this._desiredRequest;
        // A reentrant selection may have prepared against the map just removed.
        if (!this._destroyed && latest !== request && latest?.readyToApply && !latest.settled) {
          this._prepareStyleRequest(latest);
        }
        throw error;
      }
    })();
    this._mapPromise = mapPromise;
    try {
      return await mapPromise;
    } catch (error) {
      if (this._mapPromise === mapPromise) this._mapPromise = null;
      throw error;
    }
  }

  private async _ensureStableStyleForRuntime(): Promise<void> {
    for (;;) {
      if (this._destroyed) throw abortError('MapLibre service manager was destroyed');
      const desired = this._desiredRequest;
      if (desired && this._readyStyle?.requestRevision === desired.revision && desired.settled) {
        return;
      }

      if (desired?.settled && desired.failure) throw desired.failure;

      let request = desired;
      if (!request || request.settled) {
        const activeBasemap = this._activeBasemap();
        request = this._createStyleRequest(
          activeBasemap?.definition.id ?? null,
          activeBasemap?.definition.role === 'basemap'
            ? activeBasemap.definition.style
            : EMPTY_STYLE,
          this._map || this._mapPromise ? 'switch' : 'initial',
          activeBasemap?.definitionRevision,
        );
        this._desiredRequest = request;
        this._prepareStyleRequest(request);
      } else if (!this._map && !this._mapPromise) {
        this._prepareStyleRequest(request);
      } else {
        this._startDesiredStyleIfIdle();
      }

      try {
        await request.promise;
      } catch (value) {
        if (this._desiredRequest !== request) continue;
        throw value;
      }
      if (this._readyStyle?.requestRevision === request.revision) return;
    }
  }

  private _startDesiredStyleIfIdle(): void {
    const request = this._desiredRequest;
    const map = this._map;
    if (
      !request ||
      request.settled ||
      !request.readyToApply ||
      !map ||
      this._detachingFailedStyle ||
      this._appliedRequest ||
      this._parsedRequest ||
      this._readyStyle?.requestRevision === request.revision
    ) {
      return;
    }
    if (
      !request.forceEmptyStyleGeneration &&
      request.basemapId === null &&
      request.phase !== 'recovery' &&
      !this._hasActiveOverlay() &&
      request.preparedOverlays.length === 0
    ) {
      this._readyStyle = null;
      this._lastReadyBasemap = null;
      this._resolveStyleRequest(request);
      this._syncVisibility();
      return;
    }

    if (this._overlayResources.installing) {
      queueMicrotask(() => this._startDesiredStyleIfIdle());
      return;
    }

    try {
      this._overlayResources.detachBeforeStyleChange();
    } catch (value) {
      this._handleStyleDetachmentFailure(request, toError(value));
      return;
    }
    if (this._desiredRequest !== request) return;

    const generation = ++this._styleGeneration;
    this._readyStyle = null;
    this._appliedRequest = request;
    try {
      let style: string | maplibregl.StyleSpecification;
      if (request.preparedOverlays.length === 0) {
        style = request.style;
      } else {
        if (!request.composedStyle) {
          throw new Error('MapLibre composite style was not prepared');
        }
        style = request.composedStyle;
      }
      this._attachStyleLoadListener(map, request, generation);
      map.setStyle(style, { diff: false });
      this._committedRequest = null;
    } catch (value) {
      if (
        this._map === map &&
        this._styleGeneration === generation &&
        this._currentStyleRequests()[0] === request
      ) {
        this._failAppliedStyle(request, toError(value));
      }
    }
  }

  private _handleStyleDetachmentFailure(request: StyleRequest, error: Error): void {
    this._rejectStyleRequest(request, error);
    if (this._desiredRequest !== request) return;

    const committed =
      this._committedRequest &&
      this._readyStyle?.requestRevision === this._committedRequest.revision
        ? this._committedRequest
        : null;
    this._desiredRequest = committed;
    const isCurrent = (
      record: ServiceRecord,
      definitionRevision: number,
      operationRevision: number,
    ): boolean =>
      this._desiredRequest === committed &&
      this._registry.get(record.definition.id) === record &&
      record.definitionRevision === definitionRevision &&
      record.operationRevision === operationRevision;
    const requireCurrent = (
      record: ServiceRecord,
      definitionRevision: number,
      operationRevision: number,
    ): boolean => {
      if (isCurrent(record, definitionRevision, operationRevision)) return true;
      if (this._desiredRequest === committed) {
        this._desiredRequest = null;
        this._committedRequest = null;
        this._readyStyle = null;
        this._lastReadyBasemap = null;
        this._syncVisibility();
      }
      return false;
    };

    let rollbackEvent:
      | { record: ServiceRecord; definitionRevision: number; operationRevision: number }
      | undefined;
    if (request.rollback && request.basemapId !== null) {
      const rollback = this._registry.get(request.basemapId);
      if (rollback?.definition.role === 'basemap') {
        rollback.definition = cloneService(request.rollback.definition);
        rollback.definitionRevision = request.rollback.definitionRevision;
        rollbackEvent = {
          record: rollback,
          definitionRevision: rollback.definitionRevision,
          operationRevision: rollback.operationRevision,
        };
      }
    }

    let failedEvent:
      | { record: ServiceRecord; definitionRevision: number; operationRevision: number }
      | undefined;
    if (request.basemapId !== null && request.basemapId !== committed?.basemapId) {
      const failed = this._registry.get(request.basemapId);
      if (
        failed?.definition.role === 'basemap' &&
        failed.definitionRevision === request.definitionRevision
      ) {
        failed.operationRevision++;
        failed.state = {
          id: failed.definition.id,
          active: false,
          status: 'error',
          error,
        };
        failedEvent = {
          record: failed,
          definitionRevision: failed.definitionRevision,
          operationRevision: failed.operationRevision,
        };
      }
    }

    const ownerId = this._errorServiceIds.get(error);
    const owner = ownerId ? this._registry.get(ownerId) : undefined;
    if (owner?.definition.role === 'overlay') {
      const ownerDefinitionRevision = owner.definitionRevision;
      const ownerOperationRevision = owner.operationRevision;
      owner.state = {
        id: owner.definition.id,
        active: owner.state.active,
        status: 'error',
        error,
      };
      if (!requireCurrent(owner, ownerDefinitionRevision, ownerOperationRevision)) return;
      this._emitChange(owner.definition, 'status', owner.state);
      if (!requireCurrent(owner, ownerDefinitionRevision, ownerOperationRevision)) return;
      this._emitFatalError(owner.definition.id, error);
      if (!requireCurrent(owner, ownerDefinitionRevision, ownerOperationRevision)) return;
    } else {
      this.fire('error', {
        serviceId: ownerId,
        phase: this._errorPhases.get(error) ?? 'lifecycle',
        error,
        fatal: true,
      });
      if (this._desiredRequest !== committed) return;
    }

    if (rollbackEvent) {
      const { record, definitionRevision, operationRevision } = rollbackEvent;
      if (!requireCurrent(record, definitionRevision, operationRevision)) return;
      this._emitChange(record.definition, 'update', record.state);
      if (!requireCurrent(record, definitionRevision, operationRevision)) return;
    }

    if (failedEvent) {
      const { record, definitionRevision, operationRevision } = failedEvent;
      if (!requireCurrent(record, definitionRevision, operationRevision)) return;
      this._emitChange(record.definition, 'status', record.state);
      if (!requireCurrent(record, definitionRevision, operationRevision)) return;
      this._emitChange(record.definition, 'basemap', record.state);
      if (!requireCurrent(record, definitionRevision, operationRevision)) return;
    }

    if (committed?.basemapId !== null && committed?.basemapId !== undefined) {
      const previous = this._registry.get(committed.basemapId);
      if (
        previous?.definition.role === 'basemap' &&
        previous.definitionRevision === committed.definitionRevision
      ) {
        previous.operationRevision++;
        const previousOperationRevision = previous.operationRevision;
        previous.state = { id: previous.definition.id, active: true, status: 'ready' };
        if (!requireCurrent(previous, committed.definitionRevision, previousOperationRevision)) {
          return;
        }
        this._emitChange(previous.definition, 'basemap', previous.state);
        if (!requireCurrent(previous, committed.definitionRevision, previousOperationRevision)) {
          return;
        }
        this._emitChange(previous.definition, 'status', previous.state);
        if (!requireCurrent(previous, committed.definitionRevision, previousOperationRevision)) {
          return;
        }
      }
    }

    const generation = this._readyStyle?.generation;
    if (generation !== undefined) {
      void this._reconcileVisibleOverlays(generation);
    }
    this._syncVisibility();
  }

  private async _finishParsedStyle(request: StyleRequest, generation: number): Promise<void> {
    for (const { record, prepared } of request.preparedOverlays) {
      if (this._desiredRequest !== request) break;
      if (
        record.removing ||
        record.definition.role !== 'overlay' ||
        !isStyleOverlayService(record.definition)
      ) {
        continue;
      }
      const operationRevision = record.operationRevision;
      try {
        this._overlayResources.adoptStyle(record, prepared, generation);
        record.preparedStyle = { definitionRevision: record.definitionRevision, value: prepared };
      } catch (value) {
        const error = toError(value);
        this._parsedRequest = null;
        this._rejectStyleRequest(request, error);
        this._publishTransitionFailure(record, operationRevision, error);
        return;
      }
    }

    for (const record of this._registry.values()) {
      if (this._desiredRequest !== request) break;
      const preparedOverlay = request.preparedOverlays.find(
        ({ record: candidate }) => candidate === record,
      );
      if (
        record.removing ||
        record.definition.role !== 'overlay' ||
        (!record.state.active && !preparedOverlay)
      ) {
        continue;
      }
      const operationRevision = record.operationRevision;
      const publishRecoveryLoading =
        request.phase === 'recovery' &&
        record.state.status === 'error' &&
        !this._reconciliationJobs.has(record);
      try {
        if (publishRecoveryLoading) {
          record.coordinatorLoadingRevision = operationRevision;
          this._setStatus(record, operationRevision, 'loading');
          if (this._desiredRequest !== request) break;
        }
        if (!preparedOverlay || !isStyleOverlayService(record.definition)) {
          await this._reconcileOverlayForGeneration(record, operationRevision, generation);
          this._assertCurrentOperation(record, operationRevision);
        }
        this._reconciliationFailures.delete(record);
        const coordinatorRevision = record.coordinatorLoadingRevision;
        const independentJob = this._reconciliationJobs.has(record);
        if (
          coordinatorRevision === operationRevision &&
          (record.state.status !== 'loading' || independentJob)
        ) {
          record.coordinatorLoadingRevision = undefined;
        }
        if (
          this._desiredRequest === request &&
          record.state.status === 'loading' &&
          record.coordinatorLoadingRevision === operationRevision &&
          !this._reconciliationJobs.has(record)
        ) {
          this._assertCurrentOperation(record, operationRevision);
          this._assertStyleGeneration(generation);
          this._setStatus(record, operationRevision, 'ready');
          if (record.coordinatorLoadingRevision === operationRevision) {
            record.coordinatorLoadingRevision = undefined;
          }
          if (this._desiredRequest !== request) break;
        }
      } catch (value) {
        const error = toError(value);
        if (error instanceof MapLibreRequestAbort) {
          if (
            !this._isCurrentOperation(record, operationRevision) &&
            record.coordinatorLoadingRevision === operationRevision
          ) {
            record.coordinatorLoadingRevision = undefined;
          }
          break;
        }
        if (
          record.definition.role === 'overlay' &&
          isStyleOverlayService(record.definition) &&
          request.preparedOverlays.some(({ record: candidate }) => candidate === record)
        ) {
          this._parsedRequest = null;
          this._rejectStyleRequest(request, error);
          this._publishTransitionFailure(record, operationRevision, error);
          return;
        }
        if (record.coordinatorLoadingRevision === operationRevision) {
          record.coordinatorLoadingRevision = undefined;
        }
        this._reconciliationFailures.set(record, { generation, error });
        if (record.state.status !== 'idle' && !this._reconciliationJobs.has(record)) {
          this._publishTransitionFailure(record, operationRevision, error);
        }
      }
    }

    if (this._parsedRequest !== request) return;
    if (this._desiredRequest !== request) {
      this._parsedRequest = null;
      this._startDesiredStyleIfIdle();
      return;
    }

    if (request.basemapId !== null) {
      const record = this._registry.get(request.basemapId);
      if (
        !record ||
        record.definition.role !== 'basemap' ||
        record.definitionRevision !== request.definitionRevision ||
        !record.state.active
      ) {
        this._parsedRequest = null;
        this._rejectStyleRequest(request, abortError('MapLibre basemap request was superseded'));
        this._startDesiredStyleIfIdle();
        return;
      }
      const operationRevision = record.operationRevision;
      record.state = { id: record.definition.id, active: true, status: 'ready' };
      this._emitChange(record.definition, 'status', record.state);
      if (
        this._desiredRequest !== request ||
        !this._isCurrentOperation(record, operationRevision)
      ) {
        this._parsedRequest = null;
        this._startDesiredStyleIfIdle();
        return;
      }
      this._lastReadyBasemap = {
        id: record.definition.id,
        definitionRevision: record.definitionRevision,
      };
    } else {
      this._lastReadyBasemap = null;
    }

    this._readyStyle = { generation, requestRevision: request.revision };
    this._committedRequest = request;
    this._parsedRequest = null;
    if (this._host.setGlyphs) {
      const style = request.composedStyle ?? request.style;
      const template = typeof style === 'string' ? this._map?.getGlyphs() : style.glyphs;
      this._host.setGlyphs(template ? resolveStyleUrl(template, document.baseURI) : undefined);
    }
    this._resolveStyleRequest(request);
    this._syncVisibility();
  }

  private _handleDesiredSetupFailure(
    request: StyleRequest,
    error: Error,
    failedServiceId?: string,
  ): void {
    this._rejectStyleRequest(request, error);
    const trigger = request.triggerServiceId
      ? this._registry.get(request.triggerServiceId)
      : undefined;
    if (trigger?.definition.role === 'overlay' && isStyleOverlayService(trigger.definition)) {
      trigger.preparedStyle = undefined;
      trigger.state = {
        id: trigger.definition.id,
        active: false,
        status: 'error',
        error,
      };
      if (this._desiredRequest === request) {
        const committed =
          this._committedRequest &&
          this._readyStyle?.requestRevision === this._committedRequest.revision
            ? this._committedRequest
            : null;
        this._desiredRequest = committed;
      }
      this._emitFatalError(failedServiceId ?? trigger.definition.id, error);
      this._emitChange(trigger.definition, 'status', trigger.state);
      this._syncVisibility();
      return;
    }
    if (request.basemapId === null) return;
    if (!this._publishBasemapFailure(request, error)) return;
    if (this._map) this._enqueueRecovery(request);
  }

  private _handleAppliedStyleFailure(
    request: StyleRequest,
    error: Error,
    wasSettled: boolean,
    resourceOwner?: ServiceRecord,
  ): void {
    if (this._desiredRequest !== request) {
      this._startDesiredStyleIfIdle();
      return;
    }
    const trigger =
      resourceOwner ??
      (request.triggerServiceId ? this._registry.get(request.triggerServiceId) : undefined);
    const rollbackStyleOverlay = request.rollbackStyleOverlay;
    if (
      rollbackStyleOverlay &&
      this._registry.get(rollbackStyleOverlay.record.definition.id) ===
        rollbackStyleOverlay.record &&
      rollbackStyleOverlay.record.operationRevision === rollbackStyleOverlay.operationRevision &&
      resourceOwner?.definition.role !== 'basemap'
    ) {
      if (wasSettled) {
        const record = rollbackStyleOverlay.record;
        record.operationRevision++;
        record.definition = cloneService(rollbackStyleOverlay.definition);
        record.definitionRevision = rollbackStyleOverlay.definitionRevision;
        record.preparedStyle = rollbackStyleOverlay.preparedStyle;
        record.state = cloneState(rollbackStyleOverlay.state);
        const errorOwner =
          trigger?.definition.role === 'overlay' && isStyleOverlayService(trigger.definition)
            ? trigger
            : record;
        this._emitFatalError(errorOwner.definition.id, error);
        this._emitChange(record.definition, 'update', record.state);
        void this._requestCompositeStyle(record);
        return;
      }
      if (trigger?.definition.role === 'overlay' && isStyleOverlayService(trigger.definition)) {
        this._emitFatalError(trigger.definition.id, error);
      } else {
        this.fire('error', {
          serviceId: request.triggerServiceId,
          phase: this._errorPhases.get(error) ?? 'lifecycle',
          error,
          fatal: true,
        });
      }
      return;
    }
    if (trigger?.definition.role === 'overlay' && isStyleOverlayService(trigger.definition)) {
      trigger.operationRevision++;
      trigger.preparedStyle = undefined;
      trigger.state = {
        id: trigger.definition.id,
        active: false,
        status: 'error',
        error,
      };
      this._emitFatalError(trigger.definition.id, error);
      this._emitChange(trigger.definition, 'status', trigger.state);
      this._enqueueRecovery(request);
      return;
    }
    if (request.phase === 'initial' && request.basemapId === null) {
      for (const record of this._registry.values()) {
        if (this._desiredRequest !== request) return;
        if (
          record.definition.role !== 'overlay' ||
          !record.state.active ||
          record.stylePreparation
        ) {
          continue;
        }
        this._publishTransitionFailure(record, record.operationRevision, error);
      }
      if (this._desiredRequest !== request) return;
      try {
        this._resetRuntime();
      } catch {
        // The request has already rejected and reset cleared the remaining runtime state.
      }
      return;
    }
    if (request.basemapId !== null) {
      if (!this._publishBasemapFailure(request, error)) return;
    } else {
      this.fire('error', { phase: 'style', error, fatal: true });
      if (this._desiredRequest !== request) return;
    }
    this._enqueueRecovery(request);
  }

  private _publishBasemapFailure(request: StyleRequest, error: Error): boolean {
    if (this._desiredRequest !== request || request.basemapId === null) return false;
    const record = this._registry.get(request.basemapId);
    if (
      !record ||
      record.definition.role !== 'basemap' ||
      record.definitionRevision !== request.definitionRevision
    ) {
      return false;
    }
    record.operationRevision++;
    record.state = {
      id: record.definition.id,
      active: false,
      status: 'error',
      error,
    };
    if (request.rollback) {
      record.definition = cloneService(request.rollback.definition);
      record.definitionRevision = request.rollback.definitionRevision;
    }
    const { definitionRevision, operationRevision } = record;
    const isCurrentFailure = (): boolean =>
      this._desiredRequest === request &&
      this._isCurrentOperation(record, operationRevision) &&
      record.definitionRevision === definitionRevision;
    this._emitFatalError(record.definition.id, error);
    if (!isCurrentFailure()) return false;
    this._emitChange(record.definition, 'status', record.state);
    if (!isCurrentFailure()) return false;
    this._emitChange(record.definition, 'basemap', record.state);
    if (!isCurrentFailure()) return false;
    if (request.rollback) this._emitChange(record.definition, 'update', record.state);
    return this._desiredRequest === request;
  }

  private _enqueueRecovery(failedRequest: StyleRequest): void {
    if (this._desiredRequest !== failedRequest) return;
    if (failedRequest.phase === 'recovery' && failedRequest.basemapId === null) return;
    const lastReady = this._lastReadyBasemap;
    const candidate = lastReady ? this._registry.get(lastReady.id) : undefined;
    const validCandidate =
      failedRequest.phase !== 'recovery' &&
      candidate?.definition.role === 'basemap' &&
      candidate.definitionRevision === lastReady?.definitionRevision
        ? candidate
        : undefined;
    const request = this._createStyleRequest(
      validCandidate?.definition.id ?? null,
      validCandidate?.definition.role === 'basemap' ? validCandidate.definition.style : EMPTY_STYLE,
      'recovery',
      validCandidate?.definitionRevision,
      undefined,
      false,
    );
    this._desiredRequest = request;
    if (validCandidate) {
      validCandidate.operationRevision++;
      validCandidate.state = {
        id: validCandidate.definition.id,
        active: true,
        status: 'loading',
      };
      this._emitChange(validCandidate.definition, 'basemap', validCandidate.state);
      if (this._desiredRequest !== request) return;
      this._emitChange(validCandidate.definition, 'status', validCandidate.state);
      if (this._desiredRequest !== request) return;
    }
    this._prepareStyleRequest(request);
  }
  private _attachStyleLoadListener(
    map: maplibregl.Map,
    request: StyleRequest,
    generation: number,
  ): void {
    this._detachStyleLoadListener();
    const listener = (): void => this._handleStyleLoad(request, generation);
    this._styleLoadListener = { map, listener };
    map.on('style.load', listener);
  }

  private _detachStyleLoadListener(): void {
    const subscription = this._styleLoadListener;
    this._styleLoadListener = null;
    subscription?.map.off('style.load', subscription.listener);
  }

  private _failAppliedStyle(
    request: StyleRequest,
    error: Error,
    resourceOwner?: ServiceRecord,
  ): void {
    const map = this._map;
    const style = map?.style;
    const generation = this._styleGeneration;
    const wasSettled = request.settled;
    this._errorPhases.set(error, 'style');
    const cleanupErrors: Error[] = [];
    const attempt = (action: () => void): void => {
      try {
        action();
      } catch (value) {
        cleanupErrors.push(toError(value));
      }
    };

    // Native teardown may synchronously select a new style or destroy the map.
    this._detachingFailedStyle = true;
    try {
      this._appliedRequest = null;
      this._parsedRequest = null;
      this._committedRequest = null;
      this._readyStyle = null;
      this._overlayResources.reset();
      if (this._desiredRequest === request) this._rejectStyleRequest(request, error);
      attempt(() => this._detachStyleLoadListener());
      if (
        !this._destroyed &&
        map &&
        this._map === map &&
        this._styleGeneration === generation &&
        map.style === style
      ) {
        attempt(() => map.setStyle(null));
      }
    } finally {
      this._detachingFailedStyle = false;
    }

    try {
      this._handleAppliedStyleFailure(request, error, wasSettled, resourceOwner);
    } finally {
      for (const error of cleanupErrors)
        this.fire('error', { phase: 'lifecycle', fatal: false, error });
    }
  }

  private _currentStyleRequests(): StyleRequest[] {
    const committed =
      this._committedRequest &&
      this._readyStyle?.requestRevision === this._committedRequest.revision
        ? this._committedRequest
        : null;
    return [...new Set([this._appliedRequest, this._parsedRequest, committed])].filter(
      (request): request is StyleRequest => request !== null,
    );
  }

  private _handleStyleLoad(request: StyleRequest, generation: number): void {
    const isCurrent = () =>
      !this._destroyed && this._appliedRequest === request && this._styleGeneration === generation;
    if (!isCurrent()) return;
    try {
      this._detachStyleLoadListener();
    } catch (value) {
      this.fire('error', { phase: 'lifecycle', fatal: false, error: toError(value) });
    }
    if (!isCurrent()) return;
    this._appliedRequest = null;
    if (request.bootstrapStyle) {
      request.bootstrapStyle = false;
      this._startDesiredStyleIfIdle();
      return;
    }
    if (request.reapplyAfterInitial) {
      request.reapplyAfterInitial = false;
      if (request.basemapId === null && !this._hasActiveOverlay()) {
        this._map?.setStyle(null);
      }
      this._startDesiredStyleIfIdle();
      return;
    }
    this._parsedRequest = request;
    void this._finishParsedStyle(request, generation);
  }

  private _handleMapError = (event?: unknown): void => {
    const details =
      event && typeof event === 'object' ? (event as Record<string, unknown>) : undefined;
    const error = toError(details?.error ?? event);
    if (this._overlayResources.captureMutationError(error)) return;
    const sourceId = errorDetailStrings(details, ['sourceId', 'source'])[0];
    const ownedSource = sourceId
      ? this._overlayResources.findOwnedSource(sourceId, this._styleGeneration)
      : undefined;
    const request = this._currentStyleRequests()[0];
    const requestOwnerId = request
      ? findStyleResourceOwner(request.resourceOwners, details, error)
      : undefined;
    const requestOwner = requestOwnerId ? this._registry.get(requestOwnerId) : undefined;
    const owner = ownedSource ?? requestOwner;
    if (details?.tile !== undefined) {
      this.fire('error', {
        serviceId: owner?.definition.id,
        phase: 'tile',
        fatal: false,
        error,
      });
      return;
    }
    if (sourceId && owner) {
      this._errorPhases.set(error, 'source');
      this._publishTransitionFailure(owner, owner.operationRevision, error);
      return;
    }
    if (request && (this._appliedRequest === request || owner)) {
      this._failAppliedStyle(request, error, owner);
      return;
    }
    this.fire('error', { phase: 'lifecycle', fatal: false, error });
  };

  private _handleMove = (): void => {
    this._syncCamera();
  };

  private _handleResize = (): void => {
    if (!this._map || this._suspended) return;
    this._map.resize();
    this._syncCamera();
  };

  private _handleCrsChange = (): void => {
    const suspended = !this._isWebMercator(this._host.getCRS());
    this._suspended = suspended;
    this._syncVisibility();
    if (!suspended && this._map && this._hasActiveService()) {
      this._map.resize();
      this._syncCamera();
    }
  };

  private _syncCamera(): void {
    if (!this._map || this._suspended) return;
    this._map.jumpTo({ center: this._host.getCenter(), zoom: this._host.getZoom() });
  }

  private _syncVisibility(): void {
    if (!this._container) return;
    this._container.hidden = this._suspended || !this._hasActiveService();
  }

  private _hasActiveService(): boolean {
    return [...this._registry.values()].some((record) => record.state.active);
  }

  private _hasActiveOverlay(): boolean {
    return [...this._registry.values()].some(
      (record) => record.definition.role === 'overlay' && record.state.active,
    );
  }

  private _isWebMercator(crs: string): boolean {
    const normalized = crs.toLowerCase();
    return normalized === 'webmercator' || normalized === 'epsg:3857';
  }

  private _setStatus(
    record: ServiceRecord,
    operationRevision: number,
    status: MapLibreServiceState['status'],
  ): void {
    this._assertCurrentOperation(record, operationRevision);
    record.state = { id: record.definition.id, active: record.state.active, status };
    this._emitChange(record.definition, 'status', record.state);
    this._assertCurrentOperation(record, operationRevision);
  }

  private _assertCurrentOperation(record: ServiceRecord, operationRevision: number): void {
    if (!this._isCurrentOperation(record, operationRevision)) {
      throw abortError(`MapLibre service "${record.definition.id}" request was superseded`);
    }
  }

  private async _withStableStyleGeneration(
    record: ServiceRecord,
    operationRevision: number,
    body: (generation: number) => Promise<void>,
  ): Promise<void> {
    for (;;) {
      await this._ensureStableStyleForRuntime();
      this._assertCurrentOperation(record, operationRevision);
      const generation = this._readyStyle?.generation;
      if (generation === undefined) continue;
      try {
        await body(generation);
        return;
      } catch (value) {
        const error = toError(value);
        if (
          error instanceof MapLibreRequestAbort &&
          this._isCurrentOperation(record, operationRevision)
        ) {
          continue;
        }
        throw error;
      }
    }
  }

  private _assertStyleGeneration(generation: number, nativeStyleIsCurrent = true): void {
    const desiredRevision = this._desiredRequest?.revision;
    const ready =
      this._readyStyle?.generation === generation &&
      this._readyStyle.requestRevision === desiredRevision;
    const parsed =
      this._styleGeneration === generation && this._parsedRequest?.revision === desiredRevision;
    if (!nativeStyleIsCurrent || (!ready && !parsed)) {
      throw abortError('MapLibre style generation was superseded');
    }
  }

  private _isCurrentOperation(record: ServiceRecord, operationRevision: number): boolean {
    return (
      !this._destroyed &&
      this._registry.get(record.definition.id) === record &&
      record.operationRevision === operationRevision
    );
  }

  private _handleTransitionFailure(
    record: ServiceRecord,
    operationRevision: number,
    value: unknown,
  ): never {
    const error = toError(value);
    if (error instanceof MapLibreRequestAbort) throw error;
    this._assertCurrentOperation(record, operationRevision);
    if (!this._publishTransitionFailure(record, operationRevision, error)) {
      this._assertCurrentOperation(record, operationRevision);
    }
    throw error;
  }

  private _publishTransitionFailure(
    record: ServiceRecord,
    operationRevision: number,
    error: Error,
  ): boolean {
    if (!this._isCurrentOperation(record, operationRevision)) return false;
    if (record.state.status === 'error' && record.state.error === error) return true;
    record.state = {
      id: record.definition.id,
      active: record.state.active,
      status: 'error',
      error,
    };
    this._emitChange(record.definition, 'status', record.state);
    if (!this._isCurrentOperation(record, operationRevision)) return false;
    this._emitFatalError(record.definition.id, error);
    return true;
  }

  private _emitFatalError(serviceId: string, error: Error): void {
    const phase = this._errorPhases.get(error) ?? 'lifecycle';
    this.fire('error', {
      serviceId,
      phase,
      error,
      fatal: true,
    });
  }

  private _emitChange(
    definition: MapLibreService,
    reason: MapLibreServiceChangeEvent['reason'],
    state?: MapLibreServiceState,
  ): void {
    this.fire('change', {
      serviceId: definition.id,
      role: definition.role,
      reason,
      state: state && cloneState(state),
    });
  }
}

/** MapLibre manager whose runtime lifecycle is owned by its caller. */
export interface StandaloneMapLibreServiceManager extends MapLibreServiceManager {
  initialize(): Promise<void>;
  destroy(): void;
}

/** Creates a MapLibre service manager with a lifecycle owned by its caller. */
export function createMapLibreServiceManager(
  host: MapLibreServiceHost,
  options: MapLibreIntegrationOptions = {},
  loadMapLibre: MapLibreModuleLoader = () => import('maplibre-gl'),
  fetchStyle: MapLibreStyleFetch = globalThis.fetch.bind(globalThis),
): StandaloneMapLibreServiceManager {
  return new MapLibreServiceManagerImpl(host, options, loadMapLibre, fetchStyle);
}
