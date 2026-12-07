import type * as maplibregl from 'maplibre-gl';
import type { PreparedMapLibreOverlayStyle } from './maplibre-overlay-style';

export interface StyleRequestResourceOwners {
  sourceIds: Map<string, string>;
  spriteIds: Map<string, string>;
  glyphUrls: Map<string, string>;
  resourceUrls: Map<string, string>;
  runtimeUrls: Map<string, string>;
}

function normalizeResourceUrl(url: string): string {
  try {
    return new URL(url).href.replaceAll('%7B', '{').replaceAll('%7D', '}');
  } catch {
    return url;
  }
}

export function errorDetailStrings(value: unknown, keys: readonly string[]): readonly string[] {
  const values: string[] = [];
  const pending = [value];
  const visited = new Set<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || typeof current !== 'object' || visited.has(current)) continue;
    visited.add(current);
    const details = current as Record<string, unknown>;
    for (const key of keys) {
      const candidate = details[key];
      if (typeof candidate === 'string') values.push(candidate);
    }
    for (const key of ['data', 'resource', 'request', 'response', 'error']) {
      const nested = details[key];
      if (nested && typeof nested === 'object') pending.push(nested);
    }
  }
  return values;
}

function resourceUrlMatches(template: string, url: string): boolean {
  const normalizedTemplate = normalizeResourceUrl(template);
  const normalizedUrl = normalizeResourceUrl(url);
  if (normalizedTemplate === normalizedUrl) return true;
  if (
    normalizedUrl === `${normalizedTemplate}.json` ||
    normalizedUrl === `${normalizedTemplate}.png` ||
    normalizedUrl === `${normalizedTemplate}@2x.json` ||
    normalizedUrl === `${normalizedTemplate}@2x.png`
  ) {
    return true;
  }
  if (!normalizedTemplate.includes('{')) return false;
  const pattern = normalizedTemplate
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\\\{[^}]+\\\}/g, '[^/?]+');
  return new RegExp(`^${pattern}$`).test(normalizedUrl);
}

export function createStyleRequestResourceOwners(): StyleRequestResourceOwners {
  return {
    sourceIds: new Map(),
    spriteIds: new Map(),
    glyphUrls: new Map(),
    resourceUrls: new Map(),
    runtimeUrls: new Map(),
  };
}

export function indexPreparedOverlayResources(
  preparedOverlays: readonly { prepared: PreparedMapLibreOverlayStyle }[],
  basemapId: string | null,
  style: maplibregl.StyleSpecification,
): StyleRequestResourceOwners {
  const resourceOwners = createStyleRequestResourceOwners();
  const { sourceIds, spriteIds, glyphUrls, resourceUrls } = resourceOwners;
  if (basemapId) indexStyleResources(style, basemapId, resourceOwners);
  for (const { prepared } of preparedOverlays) {
    for (const sourceId of prepared.sourceIds) {
      if (!sourceIds.has(sourceId)) sourceIds.set(sourceId, prepared.serviceId);
    }
    for (const spriteId of prepared.spriteIds) {
      if (!spriteIds.has(spriteId)) spriteIds.set(spriteId, prepared.serviceId);
    }
    if (prepared.glyphs) {
      const glyphUrl = normalizeResourceUrl(prepared.glyphs);
      if (!glyphUrls.has(glyphUrl)) glyphUrls.set(glyphUrl, prepared.serviceId);
    }
    for (const url of prepared.resourceUrls) {
      const resourceUrl = normalizeResourceUrl(url);
      if (!resourceUrls.has(resourceUrl)) resourceUrls.set(resourceUrl, prepared.serviceId);
    }
  }
  return resourceOwners;
}

function indexStyleResources(
  style: maplibregl.StyleSpecification,
  serviceId: string,
  owners: StyleRequestResourceOwners,
): void {
  const record = style as unknown as Record<string, unknown>;
  const addResourceUrl = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const url = normalizeResourceUrl(value);
    if (!owners.resourceUrls.has(url)) owners.resourceUrls.set(url, serviceId);
  };
  const sources = record.sources;
  if (sources && typeof sources === 'object' && !Array.isArray(sources)) {
    for (const [sourceId, source] of Object.entries(sources)) {
      if (!owners.sourceIds.has(sourceId)) owners.sourceIds.set(sourceId, serviceId);
      if (!source || typeof source !== 'object') continue;
      const sourceRecord = source as Record<string, unknown>;
      addResourceUrl(sourceRecord.url);
      addResourceUrl(sourceRecord.data);
      if (Array.isArray(sourceRecord.tiles)) {
        for (const tile of sourceRecord.tiles) addResourceUrl(tile);
      }
      if (Array.isArray(sourceRecord.urls)) {
        for (const url of sourceRecord.urls) addResourceUrl(url);
      }
    }
  }
  if (typeof record.glyphs === 'string') {
    const glyphUrl = normalizeResourceUrl(record.glyphs);
    if (!owners.glyphUrls.has(glyphUrl)) owners.glyphUrls.set(glyphUrl, serviceId);
    addResourceUrl(record.glyphs);
  }
  const sprites =
    typeof record.sprite === 'string'
      ? [{ id: 'default', url: record.sprite }]
      : Array.isArray(record.sprite)
        ? record.sprite
        : [];
  for (const sprite of sprites) {
    if (!sprite || typeof sprite !== 'object') continue;
    const { id, url } = sprite as { id?: unknown; url?: unknown };
    if (typeof id === 'string' && !owners.spriteIds.has(id)) owners.spriteIds.set(id, serviceId);
    addResourceUrl(url);
  }
}

function findMatchingUrl(owners: ReadonlyMap<string, string>, url: string): string | undefined {
  for (const [template, owner] of owners) {
    if (resourceUrlMatches(template, url)) return owner;
  }
  return undefined;
}

function findUrlOwner(owners: StyleRequestResourceOwners, url: string): string | undefined {
  const normalizedUrl = normalizeResourceUrl(url);
  return (
    owners.runtimeUrls.get(normalizedUrl) ??
    findMatchingUrl(owners.glyphUrls, normalizedUrl) ??
    findMatchingUrl(owners.resourceUrls, normalizedUrl)
  );
}

const RESOURCE_DETAIL_KEYS = [
  'sourceId',
  'source',
  'spriteId',
  'sprite',
  'glyphs',
  'glyphUrl',
  'resourceUrl',
  'url',
];

export function findStyleResourceOwner(
  owners: StyleRequestResourceOwners,
  details: unknown,
  error: Error,
): string | undefined {
  const values = [
    ...errorDetailStrings(details, RESOURCE_DETAIL_KEYS),
    ...errorDetailStrings(error, RESOURCE_DETAIL_KEYS),
  ];
  for (const value of values) {
    const owner =
      owners.sourceIds.get(value) ?? owners.spriteIds.get(value) ?? findUrlOwner(owners, value);
    if (owner !== undefined) return owner;
  }
  return undefined;
}

const MAX_RUNTIME_URLS = 4_096;

interface StyleResourceRequest {
  resourceOwners: StyleRequestResourceOwners;
  nativeStyleRequest?: { url: string; parameters: maplibregl.RequestParameters };
}

export function wrapStyleTransformRequest(
  transformRequest: maplibregl.MapOptions['transformRequest'],
  currentRequests: () => readonly StyleResourceRequest[],
): NonNullable<maplibregl.MapOptions['transformRequest']> {
  if (!transformRequest) return () => undefined;
  return function (this: unknown, url, resourceType) {
    const current =
      resourceType === ('Style' as maplibregl.ResourceType) ? currentRequests()[0] : undefined;
    if (current?.nativeStyleRequest?.url === url) {
      const { parameters } = current.nativeStyleRequest;
      delete current.nativeStyleRequest;
      return parameters;
    }
    const result = transformRequest.call(this, url, resourceType);
    if (!result) return result;
    const targets: Array<{ request: StyleResourceRequest; owner: string }> = [];
    for (const request of currentRequests()) {
      const owner = findUrlOwner(request.resourceOwners, url);
      if (owner !== undefined) targets.push({ request, owner });
    }

    const record = (value: unknown): void => {
      if (
        !value ||
        typeof value !== 'object' ||
        !('url' in value) ||
        typeof value.url !== 'string'
      ) {
        return;
      }
      const transformedUrl = normalizeResourceUrl(value.url);
      if (transformedUrl === normalizeResourceUrl(url)) return;
      const activeRequests = currentRequests();
      for (const { request, owner } of targets) {
        if (!activeRequests.includes(request)) continue;
        const { runtimeUrls } = request.resourceOwners;
        runtimeUrls.delete(transformedUrl);
        runtimeUrls.set(transformedUrl, owner);
        if (runtimeUrls.size > MAX_RUNTIME_URLS) {
          const oldest = runtimeUrls.keys().next();
          if (!oldest.done) runtimeUrls.delete(oldest.value);
        }
      }
    };
    if (
      result &&
      typeof result === 'object' &&
      'then' in result &&
      typeof result.then === 'function'
    ) {
      void result.then(record, () => undefined);
    } else {
      record(result);
    }
    return result;
  };
}
