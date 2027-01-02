import { installExampleRendererToolbar } from './renderer-choice';
import { monitorExampleMap } from './performance-render-source';
import {
  resolveRuntimeAssets,
  type RuntimeAssetOptions,
  type RuntimeAssetSet,
} from './runtime-assets';
import { examples } from '../../../docs-meta/examples';
import { fixtureManifest, fixtureUrl } from './fixture-manifest';
import type { MapControl, MapInstance } from '@mapseekai/emap';
export type { RuntimeAssetOptions } from './runtime-assets';
export { resolveRuntimeAssets } from './runtime-assets';
export { fixtureManifest, fixtureUrl } from './fixture-manifest';
declare global {
  var emap: typeof import('@mapseekai/emap/browser');
}
type RuntimeAssetName = 'vendor' | 'core' | 'css';
type ExampleUiRuntime = Pick<
  typeof globalThis.emap,
  'BasemapControl' | 'ScaleControl' | 'StatusControl'
>;
const mapsWithExampleUi = new WeakSet<MapInstance>();
function applyIntegrity(
  element: HTMLScriptElement | HTMLLinkElement,
  integrity: string | undefined,
): void {
  if (!integrity) return;
  element.crossOrigin = 'anonymous';
  element.integrity = integrity;
}
function appendScript(url: string, integrity?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = url;
    applyIntegrity(script, integrity);
    script.addEventListener('load', () => resolve(), { once: true });
    script.addEventListener('error', () => reject(new Error(`Failed to load script: ${url}`)), {
      once: true,
    });
    document.head.append(script);
  });
}
function appendStylesheet(url: string, integrity?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const stylesheet = document.createElement('link');
    stylesheet.rel = 'stylesheet';
    stylesheet.href = url;
    applyIntegrity(stylesheet, integrity);
    stylesheet.addEventListener('load', () => resolve(), { once: true });
    stylesheet.addEventListener(
      'error',
      () => reject(new Error(`Failed to load stylesheet: ${url}`)),
      { once: true },
    );
    document.head.append(stylesheet);
  });
}
async function loadWithFallback(
  name: RuntimeAssetName,
  primaryUrl: string,
  fallbackUrl: string | undefined,
  integrity: string | undefined,
  load: (url: string, integrity?: string) => Promise<void>,
): Promise<void> {
  try {
    await load(primaryUrl, integrity);
  } catch (error) {
    if (!fallbackUrl) throw error;
    console.warn(`Failed to load ${name} runtime asset from CDN; using local fallback.`);
    await load(fallbackUrl);
  }
}
function fallbackFor(assets: RuntimeAssetSet, name: RuntimeAssetName): string | undefined {
  switch (name) {
    case 'vendor':
      return assets.fallbackVendor;
    case 'core':
      return assets.fallbackCore;
    case 'css':
      return assets.fallbackCss;
  }
}
export async function loadExampleRuntime(
  options: RuntimeAssetOptions = {},
): Promise<typeof globalThis.emap> {
  installExampleRendererToolbar();
  const assets = resolveRuntimeAssets(options);
  const stylesheet = loadWithFallback(
    'css',
    assets.css,
    fallbackFor(assets, 'css'),
    assets.integrity.css,
    appendStylesheet,
  );
  const scripts = (async () => {
    await loadWithFallback(
      'vendor',
      assets.vendor,
      fallbackFor(assets, 'vendor'),
      assets.integrity.vendor,
      appendScript,
    );
    await loadWithFallback(
      'core',
      assets.core,
      fallbackFor(assets, 'core'),
      assets.integrity.core,
      appendScript,
    );
  })();
  await Promise.all([stylesheet, scripts]);
  if (!globalThis.emap) {
    throw new Error('The emap runtime loaded without exposing globalThis.emap');
  }
  return globalThis.emap;
}
function canonicalExampleCRS(crs: string): string {
  const normalized = crs.trim().toLowerCase();
  if (normalized === 'epsg:3857' || normalized === 'webmercator') return 'EPSG:3857';
  if (normalized === 'epsg:4326' || normalized === 'wgs84') return 'EPSG:4326';
  return crs;
}
function selectCurrentCRS(select: HTMLSelectElement, crs: string): void {
  const canonical = canonicalExampleCRS(crs);
  const existing = Array.from(select.options).find((option) => option.value === canonical);
  const custom = select.querySelector<HTMLOptionElement>('option[data-current-crs]');
  if (existing) {
    custom?.remove();
  } else if (custom) {
    custom.value = canonical;
    custom.textContent = canonical;
  } else {
    const option = document.createElement('option');
    option.dataset.currentCrs = '';
    option.value = canonical;
    option.textContent = canonical;
    select.prepend(option);
  }
  select.value = canonical;
}
function embeddedExampleSource(root: Document): string | null {
  const sourceElement = root.querySelector<HTMLScriptElement>('#emap-example-source');
  if (!sourceElement?.textContent) return null;
  try {
    const source: unknown = JSON.parse(sourceElement.textContent);
    return typeof source === 'string' ? source : null;
  } catch {
    return null;
  }
}
function openExampleSourceDialog(sourceText: string, root: Document): void {
  root.querySelector('.emap-example-source-dialog')?.remove();
  const dialog = root.createElement('dialog');
  dialog.className = 'emap-example-source-dialog';
  dialog.setAttribute('aria-labelledby', 'emap-example-source-title');
  const dialogHeader = root.createElement('div');
  dialogHeader.className = 'emap-example-source-header';
  const title = root.createElement('strong');
  title.id = 'emap-example-source-title';
  title.textContent = '示例源码';
  const closeButton = root.createElement('button');
  closeButton.className = 'emap-example-source-close';
  closeButton.type = 'button';
  closeButton.setAttribute('aria-label', '关闭源码');
  closeButton.textContent = '关闭';
  dialogHeader.append(title, closeButton);
  const source = root.createElement('pre');
  const code = root.createElement('code');
  code.className = 'language-html';
  code.textContent = sourceText;
  source.append(code);
  dialog.append(dialogHeader, source);
  root.body.append(dialog);
  closeButton.addEventListener('click', () => dialog.remove());
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}
function installExampleIntro(root: Document): void {
  if (root.body.classList.contains('example-detail')) return;
  const body = root.querySelector('.emap-example-workbench-body');
  if (!body || body.querySelector('.emap-example-lede')) return;
  const path = root.location?.pathname ?? '';
  const marker = '/examples/';
  const index = path.lastIndexOf(marker);
  if (index === -1) return;
  const id = decodeURIComponent(path.slice(index + marker.length).replace(/\/+$/, ''));
  const example = examples.find((item) => item.id === id);
  if (!example) return;
  const lede = root.createElement('p');
  lede.className = 'emap-example-lede';
  lede.textContent = example.description.zh;
  const meta = root.createElement('p');
  meta.className = 'emap-example-doc-link';
  const api = root.createElement('code');
  api.textContent = example.api[0] ?? '';
  meta.append(api);
  const doc = example.docs[0];
  if (doc) {
    meta.append(' · ');
    const link = root.createElement('a');
    link.href = `/mapseekai/emap${doc.replace(/^\/docs/, '')}`;
    link.textContent = '查看文档';
    meta.append(link);
  }
  body.prepend(lede, meta);
}

export async function installExampleMapUi(
  map: MapInstance,
  runtime: ExampleUiRuntime = globalThis.emap,
  root: Document = document,
): Promise<void> {
  if (mapsWithExampleUi.has(map)) return;
  const header = root.querySelector<HTMLElement>('#header');
  if (!header) throw new Error('Example pages must provide a #header banner');
  installExampleIntro(root);
  mapsWithExampleUi.add(map);
  monitorExampleMap(map, root);
  const shell = installExampleRendererToolbar(root)!;
  shell.querySelector('.emap-example-context-tools')?.remove();
  const tools = root.createElement('div');
  tools.className = 'emap-example-context-tools';
  tools.setAttribute('role', 'group');
  tools.setAttribute(
    'aria-label',
    map.services.has('basemap')
      ? 'Example source, map coordinate system, and basemap'
      : 'Example source and map coordinate system',
  );
  const sourceText = embeddedExampleSource(root);
  if (sourceText) {
    const sourceButton = root.createElement('button');
    sourceButton.className = 'emap-example-source-button';
    sourceButton.type = 'button';
    sourceButton.setAttribute('aria-haspopup', 'dialog');
    sourceButton.textContent = '查看源码';
    sourceButton.addEventListener('click', () => openExampleSourceDialog(sourceText, root));
    tools.append(sourceButton);
  }
  const crsLabel = root.createElement('label');
  crsLabel.className = 'emap-example-crs-field';
  const crsText = root.createElement('span');
  crsText.textContent = '坐标系';
  const crsSelect = root.createElement('select');
  crsSelect.className = 'emap-example-crs-select';
  crsSelect.setAttribute('aria-label', '切换坐标系');
  crsSelect.append(new Option('EPSG:3857', 'EPSG:3857'), new Option('EPSG:4326', 'EPSG:4326'));
  crsLabel.append(crsText, crsSelect);
  const basemapState = root.createElement('span');
  basemapState.className = 'emap-example-basemap-state';
  basemapState.setAttribute('aria-live', 'polite');
  tools.append(crsLabel, basemapState);
  shell.append(tools);
  map.addControl(
    new runtime.StatusControl({ alignment: 'right', showMousePos: true, showEPSG: true }),
    'bottom-right',
  );
  map.addControl(new runtime.ScaleControl(), 'bottom-left');
  let basemapControl: MapControl | null = null;
  const syncUi = async (): Promise<void> => {
    const currentCRS = canonicalExampleCRS(
      String(map.getDisplayCRS().coordinateSystem ?? 'Unknown'),
    );
    selectCurrentCRS(crsSelect, currentCRS);
    const hasMapLibre = map.services.has('basemap');
    const supportsBasemap = hasMapLibre && currentCRS === 'EPSG:3857';
    if (supportsBasemap && !basemapControl) {
      basemapControl = new runtime.BasemapControl();
      map.addControl(basemapControl, 'top-left');
    } else if (!supportsBasemap && basemapControl) {
      map.removeControl(basemapControl);
      basemapControl = null;
    }
    basemapState.textContent = hasMapLibre
      ? supportsBasemap
        ? '底图：左上角可选'
        : '底图：仅 EPSG:3857 可用'
      : '';
  };
  map.on('crs', () => {
    void syncUi().catch((error: unknown) => console.error(error));
  });
  crsSelect.addEventListener('change', () => {
    void (async () => {
      const targetCRS = crsSelect.value;
      crsSelect.disabled = true;
      basemapState.textContent = `正在切换到 ${targetCRS}…`;
      try {
        await map.setDisplayCRS(targetCRS);
        await syncUi();
      } catch (error) {
        await syncUi();
        const message = error instanceof Error ? error.message : String(error);
        basemapState.textContent = `坐标系切换失败：${message}`;
        console.error(error);
      } finally {
        crsSelect.disabled = false;
      }
    })().catch((error: unknown) => console.error(error));
  });
  await syncUi();
}
export async function loadExampleArrow(): Promise<typeof import('@mapseekai/emap/arrow')> {
  return import('@mapseekai/emap/arrow');
}
export function exampleWorkerUrl(): string {
  return resolveRuntimeAssets().worker;
}
function fixtureMimeType(path: string): string {
  if (path.endsWith('.geojson') || path.endsWith('.json')) return 'application/geo+json';
  if (path.endsWith('.csv')) return 'text/csv';
  if (path.endsWith('.parquet') || path.endsWith('.geoparquet')) {
    return 'application/vnd.apache.parquet';
  }
  return 'application/octet-stream';
}
function fixtureName(path: string): string {
  return path.split('/').pop() || path;
}
async function fetchFixtureFile(path: string): Promise<File> {
  const response = await fetch(fixtureUrl(path));
  if (!response.ok) {
    throw new Error(`Unable to load fixture ${path} (${response.status})`);
  }
  return new File([await response.arrayBuffer()], fixtureName(path), {
    type: fixtureMimeType(path),
  });
}
async function fillJoinDefaults(root: Document): Promise<void> {
  const csv = root.querySelector<HTMLTextAreaElement>('#csv');
  const targetKey = root.querySelector<HTMLInputElement>('#target-key');
  const sourceKey = root.querySelector<HTMLInputElement>('#source-key');
  if (!csv || !targetKey || !sourceKey) {
    throw new Error('Unable to load starter data: join controls were not found');
  }
  const response = await fetch(fixtureUrl('fixtures/task-6-join.csv'));
  if (!response.ok) {
    throw new Error(`Unable to load fixture fixtures/task-6-join.csv (${response.status})`);
  }
  csv.value = await response.text();
  if (!targetKey.value) targetKey.value = 'id';
  if (!sourceKey.value) sourceKey.value = 'id';
}
function reportStarterError(root: Document, error: unknown): Error {
  const cause = error instanceof Error ? error : new Error(String(error));
  const status = root.querySelector('#status');
  if (status) status.textContent = `Unable to load starter data: ${cause.message}`;
  return cause;
}
export async function autoLoadExampleFixtures(
  id: string,
  root: Document = document,
): Promise<void> {
  try {
    const bindings = fixtureManifest[id];
    if (!bindings) throw new Error(`Unknown example fixture manifest entry: ${id}`);
    if (id === 'join') await fillJoinDefaults(root);
    for (const binding of bindings) {
      const input = root.querySelector<HTMLInputElement>(binding.selector);
      if (!input || input.type !== 'file') {
        throw new Error(`File input ${binding.selector} was not found for ${id}`);
      }
      const transfer = new DataTransfer();
      const files = await Promise.all(binding.paths.map(fetchFixtureFile));
      for (const file of files) transfer.items.add(file);
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  } catch (error) {
    throw reportStarterError(root, error);
  }
}

export function editorExamplePreset(sdk: typeof globalThis.emap) {
  return sdk.composePresets(sdk.editorPreset, { emap: [sdk.autoStylePlugin] });
}

/** Adds computation only for workbenches that execute registered operations. */
export function analysisExamplePreset(sdk: typeof globalThis.emap) {
  return sdk.composePresets(editorExamplePreset(sdk), {
    workspace: [sdk.computePlugin, sdk.analysisPlugin],
  });
}

/** Remove layers mounted by a previous upload before releasing its native source. */
export async function unloadExampleSource(map: MapInstance, id: string): Promise<void> {
  if (!map.hasSource(id)) return;
  // Each standalone demo owns its workspace. Replacing the upload discards that demo's history.
  await map.workspace.services.get('history')?.clear();
  const plan = await map.sources.preflightRemoveSource(id);
  await map.sources.confirmRemoveSource(plan, { detachLayers: true });
}

/** Fit the camera in native coordinates, accounting for single-point demo files. */
export async function fitExampleSource(map: MapInstance, id: string): Promise<void> {
  const source = map.getSource(id);
  const extent = source?.getBounds();
  if (!extent) return;
  const crs = source?.getCRS();
  if (crs && crs.type !== 'unknown' && !globalThis.emap.equalsCRS(crs, map.getDisplayCRS())) {
    await map.setDisplayCRS(crs);
  }
  map.fitBounds(extent);
  map.setInitialExtent();
}

const pendingExampleImports = new WeakMap<MapInstance, Map<string, Promise<unknown>>>();

/** A single import request publishes all native layers together, including companion files. */
export async function loadExampleVector(
  map: MapInstance,
  id: string,
  data: File | readonly File[] | object,
  options: { name?: string; format?: string; sourceCrs?: string; fit?: boolean } = {},
) {
  const { sourceCrs, fit = true, ...config } = options;
  let queue = pendingExampleImports.get(map);
  if (!queue) {
    queue = new Map();
    pendingExampleImports.set(map, queue);
  }
  const previous = queue.get(id);
  async function publish() {
    const input = { type: 'vector' as const, data, ...config };
    const placement = sourceCrs ? { sourceCrs: globalThis.emap.parseCRS(sourceCrs) } : undefined;
    if (map.hasSource(id)) {
      // The live ID remains reserved until the replacement files and their CRS have been checked.
      const check = await map.sources.preflightSource({
        entry: { id: crypto.randomUUID(), ...input, ...placement, target: 'new' },
      });
      if (check.status === 'rejected') throw new Error(check.code);
      if (check.status === 'needs-input') {
        map.sources.cancelPlan(check.requestId);
        throw new Error(check.questions.join(' '));
      }
      map.sources.cancelPlan(check.plan.planId);
      await unloadExampleSource(map, id);
    }
    await map.addSource(id, input, placement);
    if (fit) await fitExampleSource(map, id);
    const source = map.getSource(id);
    if (!source) throw new Error('数据源在导入过程中已被移除。');
    return source;
  }
  const job = previous ? previous.then(publish, publish) : publish();
  queue.set(id, job);
  try {
    return await job;
  } finally {
    if (queue.get(id) === job) queue.delete(id);
  }
}

/** Layer selectors hold stable native layer IDs. */
export function exampleLayer(sourceId: string, dataLayerId: string) {
  return { sourceId, dataLayerId };
}

/** Return a detached page for attribute previews without expanding geometry. */
export function readExampleRows(
  map: MapInstance,
  layer: import('@mapseekai/emap').SourceLayerRef,
  limit = 1000,
) {
  return map.features.page(layer, { limit }).items.map((item) => item.properties ?? {});
}

/** Use a shared snapshot while reading any number of pages from an editable layer. */
export function* exampleFeatures(
  map: MapInstance,
  ref: import('@mapseekai/emap').SourceLayerRef,
  options: { geometry?: boolean; limit?: number } = {},
) {
  const snapshot = map.features.snapshot(ref);
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    const page = map.features.page(ref, {
      snapshot,
      geometry: options.geometry,
      offset,
      limit: Math.min(500, (options.limit ?? Infinity) - offset),
    });
    yield* page.items;
    offset = page.nextOffset;
    if (offset !== undefined && options.limit !== undefined && offset >= options.limit) break;
  }
}

/** Commit a transform of the selected features in one undoable operation. */
export async function transformExampleSelection(
  map: MapInstance,
  mode: string,
  amount: number,
  dy = 0,
) {
  const refs = map.selection.getAll();
  if (!refs.length) return false;
  const target = exampleLayer(refs[0]!.sourceId, refs[0]!.dataLayerId);
  if (
    refs.some((ref) => ref.sourceId !== target.sourceId || ref.dataLayerId !== target.dataLayerId)
  ) {
    throw new Error('请只选择同一个数据图层中的要素。');
  }
  if (mode === 'translate') {
    const result = await map.editing.advanced({
      type: 'moveSelected',
      target,
      featureIds: refs.map((ref) => ref.featureId),
      delta: [amount, dy],
    });
    return result.changed;
  }
  const base = map.mutation.snapshot(target);
  const boxes = refs.flatMap((ref) => map.features.bounds(ref, base) ?? []);
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (let i = 0; i < boxes.length; i += 4) {
    minX = Math.min(minX, boxes[i]!);
    minY = Math.min(minY, boxes[i + 1]!);
    maxX = Math.max(maxX, boxes[i + 2]!);
    maxY = Math.max(maxY, boxes[i + 3]!);
  }
  if (!Number.isFinite(minX)) return false;
  const x = (minX + maxX) / 2,
    y = (minY + maxY) / 2;
  const angle = mode === 'rotate' ? (amount * Math.PI) / 180 : 0;
  const scale = mode === 'scale' ? amount : 1;
  const cos = Math.cos(angle) * scale,
    sin = Math.sin(angle) * scale;
  function transform(value: unknown): unknown {
    if (!Array.isArray(value)) return value;
    const coords: unknown[] = value;
    if (typeof coords[0] !== 'number') return coords.map(transform);
    if (typeof coords[1] !== 'number') throw new Error('几何坐标需要完整的 XY 分量');
    const dx = coords[0] - x,
      dy = coords[1] - y;
    return [x + cos * dx - sin * dy, y + sin * dx + cos * dy, ...coords.slice(2)];
  }
  const changes = refs.map((ref) => {
    const { geometry } = map.features.get(ref, { snapshot: base, geometry: true, fields: [] });
    if (!geometry || !('coordinates' in geometry)) throw new Error('当前要素没有可变换的坐标');
    return {
      type: 'feature.replace' as const,
      target: ref,
      geometry: { type: geometry.type, coordinates: transform(geometry.coordinates) },
    };
  });
  return (await map.mutation.apply({ base: [base], changes })).changed;
}

/** Pointer ownership and keyboard steps share the same selection and mutation path. */
export function installExampleTransform(map: MapInstance, mode: () => string) {
  let start: import('@mapseekai/emap').XY | undefined;
  const release = map.tools.register({
    id: 'transform-selection',
    pointerDown(event) {
      const hit = event.hits.find((item) => item.kind === 'vector');
      if (!hit || hit.kind !== 'vector' || !map.selection.has(hit.feature)) return;
      start = event.coordinate;
      return true;
    },
    async pointerUp(event) {
      if (!start) return;
      const [x, y] = start;
      start = undefined;
      const dx = event.coordinate[0] - x,
        dy = event.coordinate[1] - y;
      if (!dx && !dy) return;
      const action = mode();
      const amount =
        action === 'translate'
          ? dx
          : action === 'rotate'
            ? event.pixel[0] - map.project(x, y)[0]
            : Math.exp((event.pixel[0] - map.project(x, y)[0]) / 100);
      await transformExampleSelection(map, action, amount, dy);
    },
    click(event) {
      const hit = event.hits.find((item) => item.kind === 'vector');
      if (!hit || hit.kind !== 'vector') {
        map.selection.clear();
        return;
      }
      const ref = hit.feature;
      if (!event.shiftKey) map.selection.set([ref]);
      else if (map.selection.has(ref))
        map.selection.set(
          map.selection
            .getAll()
            .filter(
              (item) =>
                item.sourceId !== ref.sourceId ||
                item.dataLayerId !== ref.dataLayerId ||
                item.featureId !== ref.featureId,
            ),
        );
      else map.selection.set([...map.selection.getAll(), ref]);
    },
    cancel() {
      start = undefined;
    },
  });
  map.tools.activate('transform-selection');
  map.once('dispose', release);
}

/** Add schema and write the column in the same undo step. */
export async function writeExampleColumns(
  map: MapInstance,
  target: import('@mapseekai/emap').SourceLayerRef,
  columns: ReadonlyMap<string, readonly unknown[]>,
) {
  const base = map.mutation.snapshot(target);
  const ids = Array.from(exampleFeatures(map, target), (row) => row.feature.featureId);
  const fields = map.attributes.fields(target);
  const changes: import('@mapseekai/emap').Change[] = [];
  for (const [field, values] of columns) {
    if (values.length !== ids.length) throw new Error('字段值数量与要素数量不符');
    if (!fields.some((item) => item.name === field)) {
      const sample = values.find((value) => value != null);
      const type =
        typeof sample === 'number' ? 'float64' : typeof sample === 'boolean' ? 'boolean' : 'string';
      changes.push({ type: 'field.add', target, field: { name: field, type, nullable: true } });
    }
    changes.push({ type: 'attribute.column', target, field, ids, values });
  }
  if (changes.length) await map.mutation.apply({ base: [base], changes });
}

/** Demo grammar restricted to scalar fields, no executable input. */
export function exampleScalar(text: string, fields: Readonly<Record<string, unknown>>): unknown {
  const value = text.trim();
  if (/^(?:true|false|null|-?\d+(?:\.\d+)?)$/.test(value)) return JSON.parse(value);
  if (/^"[^"]*"$|^'[^']*'$/.test(value)) return value.slice(1, -1);
  const match = /^(?:(?:this|d|properties|\$\.properties)\.)?([\p{L}_][\p{L}\d_]*)$/u.exec(value);
  if (!match || !Object.hasOwn(fields, match[1]!))
    throw new Error('未知字段或不支持的表达式: ' + value);
  return fields[match[1]!];
}

export function exampleMatches(text: string, fields: Readonly<Record<string, unknown>>) {
  if (!text.trim()) return true;
  const test = /^(.+?)\s*(===|!==|>=|<=|==|!=|>|<)\s*(.+)$/.exec(text);
  if (!test) throw new Error('请使用字段比较，例如 pop > 100');
  const a = exampleScalar(test[1]!, fields),
    b = exampleScalar(test[3]!, fields);
  switch (test[2]) {
    case '===':
    case '==':
      return a === b;
    case '!==':
    case '!=':
      return a !== b;
    case '>':
      return Number(a) > Number(b);
    case '<':
      return Number(a) < Number(b);
    case '>=':
      return Number(a) >= Number(b);
    case '<=':
      return Number(a) <= Number(b);
    default:
      throw new Error('需要比较操作符');
  }
}

export function exampleCalculation(
  expression: string,
  fields: Readonly<Record<string, unknown>>,
): unknown {
  const upper = /^(\w+)\.toUpperCase\(\)$/.exec(expression);
  if (upper) return String(exampleScalar(upper[1]!, fields)).toUpperCase();

  const substring = /^(\w+)\.substr\((\d+),\s*(\d+)\)$/.exec(expression);
  if (substring)
    return String(exampleScalar(substring[1]!, fields)).slice(
      Number(substring[2]),
      Number(substring[2]) + Number(substring[3]),
    );
  const parts = /^(.+?)\s*([+*/-])\s*(.+)$/.exec(expression);
  if (!parts) return exampleScalar(expression, fields);
  const a = Number(exampleScalar(parts[1]!, fields)),
    b = Number(exampleScalar(parts[3]!, fields));
  const result =
    parts[2] === '+' ? a + b : parts[2] === '-' ? a - b : parts[2] === '*' ? a * b : a / b;
  return Number.isFinite(result) ? result : null;
}
