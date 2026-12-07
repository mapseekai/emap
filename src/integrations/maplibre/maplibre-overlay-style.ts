import { createAbortScope } from '../../shared/abort-scope';
import type * as maplibregl from 'maplibre-gl';
import { awaitWithSignal } from '../../shared/await-with-signal';
import type { MapLibreOverlayStyleService } from './maplibre-service';

export interface PreparedMapLibreOverlayStyle {
  serviceId: string;
  style: maplibregl.StyleSpecification;
  sourceIds: readonly string[];
  layerIds: readonly string[];
  layerVisibility: ReadonlyMap<string, LayerVisibility>;
  spriteIds: readonly string[];
  glyphs?: string;
  resourceUrls: ReadonlySet<string>;
}

const IMAGE_PROPERTIES = [
  ['layout', 'icon-image'],
  ['paint', 'background-pattern'],
  ['paint', 'fill-pattern'],
  ['paint', 'fill-extrusion-pattern'],
  ['paint', 'line-pattern'],
] as const;

type StyleObject = Record<string, unknown>;

type SpriteEntry = { id: string; url: string };
type LayerVisibility = NonNullable<
  Extract<maplibregl.LayerSpecification, { type: 'symbol' }>['layout']
>['visibility'];

interface SpriteNamespace {
  prefix: string;
  defaultPrefix: string;
  namedPrefixes: readonly string[];
}

function isStyleObject(value: unknown): value is StyleObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function overlayPrefix(serviceId: string): string {
  return `emap-overlay:${encodeURIComponent(serviceId)}`;
}

export function resolveStyleUrl(url: string, baseUrl: string | undefined): string {
  if (/^[A-Za-z][A-Za-z\d+.-]*:/.test(url) || !baseUrl) return url;
  try {
    return new URL(url, baseUrl).href.replaceAll('%7B', '{').replaceAll('%7D', '}');
  } catch {
    return url;
  }
}

function assertUnique(ids: readonly string[]): void {
  if (new Set(ids).size !== ids.length) {
    throw new Error('MapLibre overlay style generated IDs must be unique');
  }
}

function normalizeSprite(
  sprite: maplibregl.StyleSpecification['sprite'],
  prefix: string,
  baseUrl: string | undefined,
  resourceUrls: Set<string>,
): { sprites: SpriteEntry[]; namespace?: SpriteNamespace } {
  const spriteInput = sprite === '' ? resolveStyleUrl(sprite, baseUrl) : sprite;
  if (!spriteInput) return { sprites: [] };

  const input: SpriteEntry[] =
    typeof spriteInput === 'string' ? [{ id: 'default', url: spriteInput }] : spriteInput;
  if (input.length === 0) return { sprites: [] };
  const sprites = input.map(({ id, url }) => {
    const normalizedUrl = resolveStyleUrl(url, baseUrl);
    resourceUrls.add(normalizedUrl);
    return { id: `${prefix}:${id}`, url: normalizedUrl };
  });
  assertUnique(sprites.map((item) => item.id));

  const hasDefault = input.some(({ id }) => id === 'default');
  return {
    sprites,
    namespace: {
      prefix: `${prefix}:`,
      defaultPrefix: hasDefault ? `${prefix}:default:` : `${prefix}:`,
      namedPrefixes: hasDefault
        ? input.filter(({ id }) => id !== 'default').map(({ id }) => `${id}:`)
        : [],
    },
  };
}

function prefixImageName(
  value: unknown,
  namespace: SpriteNamespace,
  preserveEmpty: boolean,
): unknown {
  if (typeof value === 'string') {
    if (value === '') return value;
    const named = namespace.namedPrefixes.some((prefix) => value.startsWith(prefix));
    return `${named ? namespace.prefix : namespace.defaultPrefix}${value}`;
  }
  if (!Array.isArray(value)) return value;
  if (!preserveEmpty && namespace.namedPrefixes.length === 0) {
    return ['concat', namespace.defaultPrefix, value];
  }
  const name = ['var', 'emap_image_name'];
  const namedSprite = namespace.namedPrefixes.map((prefix) => [
    '==',
    ['index-of', prefix, name],
    0,
  ]);
  const prefix =
    namedSprite.length > 0
      ? ['case', ['any', ...namedSprite], namespace.prefix, namespace.defaultPrefix]
      : namespace.defaultPrefix;
  return [
    'let',
    'emap_image_name',
    ['to-string', value],
    ['case', ['==', name, ''], '', ['concat', prefix, name]],
  ];
}

function rewriteImageOutput(
  value: unknown,
  namespace: SpriteNamespace,
  position: 'property' | 'fallback' | 'binding' = 'property',
): unknown {
  const prefixOutput = () =>
    position === 'binding' ? value : prefixImageName(value, namespace, position === 'fallback');
  if (!Array.isArray(value)) return prefixOutput();
  const expression: unknown[] = value;
  const operator = expression[0];
  if (operator === 'image') {
    return [operator, prefixImageName(expression[1], namespace, true), ...expression.slice(2)];
  }
  if (operator === 'coalesce') {
    const candidate = position === 'binding' ? position : 'fallback';
    return [
      operator,
      ...expression.slice(1).map((arg) => rewriteImageOutput(arg, namespace, candidate)),
    ];
  }
  if (operator === 'var' && position !== 'binding') {
    return ['case', ['==', ['typeof', value], 'resolvedImage'], value, prefixOutput()];
  }

  const rewritten = [...expression];
  const rewriteBranch = (index: number) => {
    rewritten[index] = rewriteImageOutput(rewritten[index], namespace, position);
  };
  if (operator === 'let') {
    for (let index = 2; index < rewritten.length - 1; index += 2) {
      rewritten[index] = rewriteImageOutput(rewritten[index], namespace, 'binding');
    }
    rewriteBranch(rewritten.length - 1);
  } else if (operator === 'step') {
    for (let index = 2; index < rewritten.length; index += 2) rewriteBranch(index);
  } else if (
    operator === 'interpolate' ||
    operator === 'interpolate-hcl' ||
    operator === 'interpolate-lab'
  ) {
    for (let index = 4; index < rewritten.length; index += 2) rewriteBranch(index);
  } else if (operator === 'case' || operator === 'match') {
    for (let index = operator === 'case' ? 2 : 3; index < rewritten.length - 1; index += 2) {
      rewriteBranch(index);
    }
    rewriteBranch(rewritten.length - 1);
  } else {
    return prefixOutput();
  }
  return rewritten;
}

function rewriteImageReferences(
  layer: maplibregl.LayerSpecification,
  namespace: SpriteNamespace | undefined,
): void {
  if (!namespace || !isStyleObject(layer)) return;
  for (const [section, property] of IMAGE_PROPERTIES) {
    const values: unknown = layer[section];
    if (!isStyleObject(values) || !Object.hasOwn(values, property)) continue;
    values[property] = rewriteImageOutput(values[property], namespace);
  }
}

function normalizeSourceUrls(
  source: StyleObject,
  baseUrl: string | undefined,
  resourceUrls: Set<string>,
): void {
  if (typeof source.url === 'string') {
    const normalizedUrl = resolveStyleUrl(source.url, baseUrl);
    source.url = normalizedUrl;
    resourceUrls.add(normalizedUrl);
  }
  if (source.type === 'geojson' && typeof source.data === 'string') {
    const normalizedUrl = resolveStyleUrl(source.data, baseUrl);
    source.data = normalizedUrl;
    resourceUrls.add(normalizedUrl);
  }
  for (const property of ['tiles', 'urls'] as const) {
    const urls = source[property];
    if (!Array.isArray(urls)) continue;
    source[property] = urls.map((url: unknown) => {
      if (typeof url !== 'string') return url;
      const normalizedUrl = resolveStyleUrl(url, baseUrl);
      resourceUrls.add(normalizedUrl);
      return normalizedUrl;
    });
  }
}

export function normalizeMapLibreStyleUrls(
  style: maplibregl.StyleSpecification,
  baseUrl: string,
): maplibregl.StyleSpecification {
  const sources = Object.fromEntries(
    Object.entries(style.sources).map(([sourceId, source]) => {
      const normalizedSource = structuredClone(source);
      if (isStyleObject(normalizedSource)) {
        normalizeSourceUrls(normalizedSource, baseUrl, new Set());
      }
      return [sourceId, normalizedSource];
    }),
  );
  const sprite =
    typeof style.sprite === 'string'
      ? resolveStyleUrl(style.sprite, baseUrl)
      : style.sprite?.map((entry) => ({ ...entry, url: resolveStyleUrl(entry.url, baseUrl) }));
  const glyphs = style.glyphs && resolveStyleUrl(style.glyphs, baseUrl);

  return {
    ...style,
    sources,
    ...(sprite ? { sprite } : {}),
    ...(glyphs ? { glyphs } : {}),
  };
}

/** Fetches styles used by the MapLibre manager. */
export type MapLibreStyleFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface LoadMapLibreOverlayStyleOptions {
  signal: AbortSignal;
  transformRequest?: maplibregl.RequestTransformFunction;
  validateStyle?: boolean;
  fetch: MapLibreStyleFetch;
  timeoutMs?: number;
}

function findMapLibreStyleError(
  style: maplibregl.StyleSpecification,
  { latest, validateStyleMin }: typeof import('@maplibre/maplibre-gl-style-spec'),
): maplibregl.ValidationError | undefined {
  const errors = validateStyleMin(style).filter(({ severity }) => severity !== 'warning');
  if (errors.length === 0) return;

  const sourceTypes = new Set(
    Object.keys(latest)
      .filter((key) => key.startsWith('source_'))
      .map((key) => key.slice('source_'.length).replaceAll('_', '-')),
  );
  const delegatedSourceErrors = new Set<string>();
  for (const [id, source] of Object.entries(style.sources)) {
    if (typeof source.type !== 'string' || !source.type || sourceTypes.has(source.type)) {
      continue;
    }
    // Validate the source alone to match its exact diagnostics even when other IDs contain dots.
    for (const { message } of validateStyleMin({
      version: 8,
      sources: { [id]: source },
      layers: [],
    })) {
      delegatedSourceErrors.add(message);
    }
  }
  return errors.find(({ message }) => !delegatedSourceErrors.has(message));
}

export function usesMapLibreProtocol(url: string): boolean {
  return /^[a-z][a-z\d+.-]*:/i.test(url) && !/^https?:/i.test(url);
}

async function fetchMapLibreStyle<T>(
  styleUrl: string,
  options: LoadMapLibreOverlayStyleOptions,
  prepare: (style: maplibregl.StyleSpecification, baseUrl: string) => T,
  delegateProtocol?: (request: maplibregl.RequestParameters) => T,
): Promise<T> {
  const timeoutController = new AbortController();
  const scope = createAbortScope([options.signal, timeoutController.signal]);
  const timeoutMs = options.timeoutMs ?? 30_000;
  const timeoutReason = new DOMException('Timed out', 'TimeoutError');
  const timeout = globalThis.setTimeout(() => timeoutController.abort(timeoutReason), timeoutMs);
  try {
    if (scope.signal.aborted) throw scope.signal.reason;
    const transformed = options.transformRequest
      ? await awaitWithSignal(
          Promise.resolve(options.transformRequest(styleUrl, 'Style' as maplibregl.ResourceType)),
          scope.signal,
        )
      : undefined;
    const request = transformed ?? { url: styleUrl };
    if (delegateProtocol && usesMapLibreProtocol(request.url)) return delegateProtocol(request);
    const headers = new Headers(request.headers as HeadersInit | undefined);
    if (!headers.has('Accept')) headers.set('Accept', 'application/json');
    const response = await awaitWithSignal(
      options.fetch(request.url, {
        signal: scope.signal,
        headers,
        method: request.method,
        body: request.body,
        credentials: request.credentials,
        cache: request.cache,
        referrerPolicy: request.referrerPolicy,
      }),
      scope.signal,
    );
    if (!response.ok) {
      throw new Error(`MapLibre style request failed: HTTP ${response.status}`);
    }
    const style: unknown = await awaitWithSignal(response.json(), scope.signal);
    assertMapLibreStyle(style, 'MapLibre');
    if (options.validateStyle !== false) {
      const styleSpec = await awaitWithSignal(
        import('@maplibre/maplibre-gl-style-spec'),
        scope.signal,
      );
      const error = findMapLibreStyleError(style, styleSpec);
      if (error) throw new Error(`MapLibre style is invalid: ${error.message}`);
    }
    return prepare(style, response.url);
  } catch (error) {
    if (error === timeoutReason) {
      throw new Error(`MapLibre style request timed out after ${timeoutMs}ms`, { cause: error });
    }
    throw error;
  } finally {
    globalThis.clearTimeout(timeout);
    scope.dispose();
  }
}

export function loadMapLibreStyle(
  styleUrl: string,
  options: LoadMapLibreOverlayStyleOptions,
  delegateProtocol?: (request: maplibregl.RequestParameters) => string,
): Promise<maplibregl.StyleSpecification | string> {
  return fetchMapLibreStyle<maplibregl.StyleSpecification | string>(
    styleUrl,
    options,
    normalizeMapLibreStyleUrls,
    delegateProtocol,
  );
}

export async function loadMapLibreOverlayStyle(
  service: MapLibreOverlayStyleService,
  options: LoadMapLibreOverlayStyleOptions,
): Promise<PreparedMapLibreOverlayStyle> {
  if (typeof service.style !== 'string') {
    return prepareMapLibreOverlayStyle(service.id, service.style);
  }

  try {
    return await fetchMapLibreStyle(service.style, options, (style, baseUrl) =>
      prepareMapLibreOverlayStyle(service.id, style, baseUrl),
    );
  } catch (error) {
    if (error instanceof Error && error.name !== 'AbortError') {
      error.message = error.message.replace('MapLibre style', 'MapLibre overlay style');
    }
    throw error;
  }
}

function assertMapLibreStyle(
  style: unknown,
  owner = 'MapLibre overlay',
): asserts style is maplibregl.StyleSpecification {
  if (!isStyleObject(style) || style.version !== 8) {
    throw new Error(`${owner} styles must use version 8`);
  }
  if (!isStyleObject(style.sources)) throw new Error(`${owner} style sources must be an object`);
  if (!Array.isArray(style.layers)) throw new Error(`${owner} style layers must be an array`);
  for (const [id, source] of Object.entries(style.sources)) {
    if (!isStyleObject(source)) throw new Error(`${owner} style source "${id}" must be an object`);
  }
  for (const [index, layer] of style.layers.entries()) {
    if (!isStyleObject(layer))
      throw new Error(`${owner} style layer at index ${index} must be an object`);
    if (typeof layer.id !== 'string') throw new Error(`${owner} style layers require string IDs`);
  }
  if (style.glyphs !== undefined && typeof style.glyphs !== 'string') {
    throw new Error(`${owner} style glyphs must be a string`);
  }
  if (style.sprite !== undefined && typeof style.sprite !== 'string') {
    if (!Array.isArray(style.sprite)) {
      throw new Error(`${owner} style sprite must be a string or an array`);
    }
    for (const [index, sprite] of style.sprite.entries()) {
      if (
        !isStyleObject(sprite) ||
        typeof sprite.id !== 'string' ||
        typeof sprite.url !== 'string'
      ) {
        throw new Error(`${owner} style sprite at index ${index} must have string id and url`);
      }
    }
  }
}

export function prepareMapLibreOverlayStyle(
  serviceId: string,
  style: unknown,
  baseUrl?: string,
): PreparedMapLibreOverlayStyle {
  assertMapLibreStyle(style);
  const input = structuredClone(style);
  const prefix = overlayPrefix(serviceId);
  assertUnique(input.layers.map((layer) => layer.id));

  const resourceUrls = new Set<string>();
  const sources: Record<string, maplibregl.SourceSpecification> = {};
  for (const [sourceId, source] of Object.entries(input.sources)) {
    if (isStyleObject(source)) normalizeSourceUrls(source, baseUrl, resourceUrls);
    sources[`${prefix}:${sourceId}`] = source;
  }
  const sourceIds = Object.keys(sources);
  const sprite = normalizeSprite(input.sprite, prefix, baseUrl, resourceUrls);
  const glyphs = input.glyphs && resolveStyleUrl(input.glyphs, baseUrl);
  if (glyphs) resourceUrls.add(glyphs);

  const layerVisibility = new Map<string, LayerVisibility>();
  const layers = input.layers.filter((layer) => layer.type !== 'background');
  for (const layer of layers) {
    layer.id = `${prefix}:${layer.id}`;
    layerVisibility.set(layer.id, 'layout' in layer ? layer.layout?.visibility : undefined);
    if ('source' in layer && typeof layer.source === 'string') {
      layer.source = `${prefix}:${layer.source}`;
    }
    rewriteImageReferences(layer, sprite.namespace);
  }
  const layerIds = layers.map((layer) => layer.id);

  return {
    serviceId,
    style: {
      ...input,
      sources,
      layers,
      ...(sprite.sprites.length > 0 ? { sprite: sprite.sprites } : { sprite: undefined }),
      ...(glyphs ? { glyphs } : {}),
    },
    sourceIds,
    layerIds,
    layerVisibility,
    spriteIds: sprite.sprites.map((item) => item.id),
    ...(glyphs ? { glyphs } : {}),
    resourceUrls,
  };
}

function asSpriteArray(sprite: maplibregl.StyleSpecification['sprite']): SpriteEntry[] {
  if (!sprite) return [];
  return typeof sprite === 'string' ? [{ id: 'default', url: sprite }] : structuredClone(sprite);
}

export function composeMapLibreStyle(
  baseStyle: maplibregl.StyleSpecification,
  overlays: readonly { prepared: PreparedMapLibreOverlayStyle; visible: boolean }[],
): maplibregl.StyleSpecification {
  const composed = structuredClone(baseStyle);
  const glyphUrls = new Set<string>();
  if (typeof composed.glyphs === 'string' && composed.glyphs) glyphUrls.add(composed.glyphs);
  for (const { prepared } of overlays) {
    if (prepared.glyphs) glyphUrls.add(prepared.glyphs);
  }
  if (glyphUrls.size > 1) {
    throw new Error('MapLibre overlay glyphs URL conflicts with the active style');
  }

  const sources = { ...composed.sources };
  const layers = [...composed.layers];
  const sourceIds = Object.keys(sources);
  const layerIds = layers.map((layer) => layer.id);
  const overlaySprites = overlays.flatMap(({ prepared }) => asSpriteArray(prepared.style.sprite));
  const sprites =
    overlaySprites.length > 0 ? [...asSpriteArray(composed.sprite), ...overlaySprites] : [];

  for (const { prepared, visible } of overlays) {
    for (const sourceId of prepared.sourceIds) {
      if (sourceIds.includes(sourceId))
        throw new Error('MapLibre overlay style generated IDs must be unique');
      sourceIds.push(sourceId);
      sources[sourceId] = structuredClone(prepared.style.sources[sourceId]);
    }
    for (const layer of prepared.style.layers) {
      if (layerIds.includes(layer.id))
        throw new Error('MapLibre overlay style generated IDs must be unique');
      layerIds.push(layer.id);
      const clonedLayer = structuredClone(layer) as StyleObject;
      if (!visible) {
        clonedLayer.layout = {
          ...(clonedLayer.layout as StyleObject | undefined),
          visibility: 'none',
        };
      }
      layers.push(clonedLayer as maplibregl.LayerSpecification);
    }
  }
  assertUnique(sprites.map((sprite) => sprite.id));

  const [glyphs] = glyphUrls;
  return {
    ...composed,
    sources,
    layers,
    ...(glyphs ? { glyphs } : {}),
    ...(overlaySprites.length > 0 ? { sprite: sprites } : {}),
  };
}
