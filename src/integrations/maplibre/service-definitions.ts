import type {
  MapLibreService,
  MapLibreOverlayService,
  MapLibreOverlayStyleService,
  MapLibreOverlayResourceService,
} from './maplibre-service';

const SOURCE_OPTIONAL_LAYER_TYPES = new Set(['background', 'custom', 'sky']);

export function isStyleOverlayService(
  service: MapLibreOverlayService,
): service is MapLibreOverlayStyleService {
  return 'style' in service && service.style !== undefined;
}

export function isResourceOverlayService(
  service: MapLibreOverlayService,
): service is MapLibreOverlayResourceService {
  return 'sources' in service || 'layers' in service;
}

export function cloneService(service: MapLibreService): MapLibreService {
  if (service.role === 'basemap' || isStyleOverlayService(service)) {
    return {
      ...service,
      style: typeof service.style === 'string' ? service.style : structuredClone(service.style),
    };
  }
  return {
    ...service,
    sources: structuredClone(service.sources),
    layers: structuredClone(service.layers),
  };
}

function validateServiceId(id: string): void {
  if (typeof id !== 'string' || id.trim() === '') {
    throw new Error('MapLibre service id must be a non-empty string');
  }
}

function validateOverlayDefinition(
  service: MapLibreOverlayService,
  registry: ReadonlyMap<string, { definition: MapLibreService }>,
  replacingId?: string,
): void {
  const isStyle = isStyleOverlayService(service);
  const isResource = isResourceOverlayService(service);
  if (isStyle === isResource) {
    throw new Error(
      `MapLibre overlay service "${service.id}" must define exactly one of style or sources/layers`,
    );
  }
  if (isStyle) {
    if (
      typeof service.style !== 'string' &&
      (typeof service.style !== 'object' || service.style === null || Array.isArray(service.style))
    ) {
      throw new Error(`MapLibre overlay service "${service.id}" must define a valid style`);
    }
    return;
  }

  if (!service.sources || typeof service.sources !== 'object' || Array.isArray(service.sources)) {
    throw new Error(`MapLibre overlay service "${service.id}" must define sources`);
  }
  if (!Array.isArray(service.layers)) {
    throw new Error(`MapLibre overlay service "${service.id}" must define layers`);
  }

  const sourceIds = new Set(Object.keys(service.sources));
  const layerIds = new Set<string>();
  for (const [sourceId] of Object.entries(service.sources)) {
    if (sourceId.trim() === '')
      throw new Error('MapLibre overlay source id must be a non-empty string');
  }

  for (const layer of service.layers) {
    if (
      !layer ||
      typeof layer !== 'object' ||
      typeof layer.id !== 'string' ||
      layer.id.trim() === ''
    ) {
      throw new Error('MapLibre overlay layer id must be a non-empty string');
    }
    if (layerIds.has(layer.id)) {
      throw new Error(`MapLibre overlay layer "${layer.id}" already exists`);
    }
    layerIds.add(layer.id);

    const layerRecord = layer as unknown as Record<string, unknown>;
    if (Object.hasOwn(layerRecord, 'source')) {
      const sourceId = layerRecord.source;
      if (typeof sourceId !== 'string' || !sourceIds.has(sourceId)) {
        throw new Error(
          `MapLibre overlay layer "${layer.id}" references unknown source "${String(sourceId)}"`,
        );
      }
    } else if (!SOURCE_OPTIONAL_LAYER_TYPES.has(layer.type)) {
      throw new Error(`MapLibre overlay layer "${layer.id}" requires a source`);
    }
  }

  for (const [serviceId, record] of registry) {
    if (
      serviceId === replacingId ||
      record.definition.role !== 'overlay' ||
      !isResourceOverlayService(record.definition)
    ) {
      continue;
    }
    for (const sourceId of Object.keys(record.definition.sources)) {
      if (sourceIds.has(sourceId)) {
        throw new Error(`MapLibre overlay source "${sourceId}" already exists`);
      }
    }
    for (const layer of record.definition.layers) {
      if (layerIds.has(layer.id)) {
        throw new Error(`MapLibre overlay layer "${layer.id}" already exists`);
      }
    }
  }
}

export function validateService(
  service: MapLibreService,
  registry: ReadonlyMap<string, { definition: MapLibreService }>,
  replacingId?: string,
): void {
  if (!service || typeof service !== 'object')
    throw new Error('MapLibre service must be an object');
  validateServiceId(service.id);
  if (typeof service.name !== 'string' || service.name.trim() === '') {
    throw new Error(`MapLibre service "${service.id}" must have a name`);
  }
  const { role, id } = service;
  if (role !== 'basemap' && role !== 'overlay') {
    throw new Error(`MapLibre service "${id}" has an invalid role`);
  }
  if (role === 'overlay') {
    validateOverlayDefinition(service, registry, replacingId);
  }
}
