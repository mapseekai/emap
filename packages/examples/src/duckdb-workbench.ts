import type { VectorDataset } from '@mapseekai/emap/data';
import {
  DuckDbRuntimeScope,
  duckDbToolbox,
  runDuckDbTool,
  openDuckDbVectorQuery,
  type DuckDbRuntime,
  type DuckDbToolParameter,
  type DuckDbVectorQuery,
} from '@mapseekai/emap/duckdb';
import { getExampleRenderer } from './renderer-choice';
import {
  editorExamplePreset,
  autoLoadExampleFixtures,
  installExampleMapUi,
  loadExampleRuntime,
  loadExampleVector,
  fitExampleSource,
  unloadExampleSource,
} from './example-runtime';
import { createDuckDbSpatialAggregateRunCoordinator } from './duckdb-spatial-aggregate-run-coordinator';

export interface ToolRequest {
  tool: string;
  params?: Record<string, unknown>;
  project?: boolean;
}

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error('DuckDB example is missing #' + id);
  return node as T;
}
const value = (id: string) => element<HTMLInputElement>(id).value.trim();

export async function executeTool(
  runtime: DuckDbRuntime,
  request: ToolRequest,
  datasets: readonly VectorDataset[],
  signal: AbortSignal,
) {
  const definition = duckDbToolbox.tools.find((tool) => tool.id === request.tool);
  if (!definition) throw new Error('未知工具：' + request.tool);
  const inputs: Record<string, VectorDataset> = {};
  for (const [i, input] of definition.inputs.entries()) {
    const dataset = datasets[i];
    if (!dataset) {
      if (input.required) throw new Error('缺少输入图层 ' + input.name);
      continue;
    }
    inputs[input.name] =
      request.project && dataset.info.crs?.coordinateSystem !== 'EPSG:3857'
        ? await runDuckDbTool(runtime, 'reproject', {
            inputs: { input: dataset },
            params: { targetCrs: 'EPSG:3857' },
            signal,
          })
        : dataset;
  }
  return runDuckDbTool(runtime, definition.id, { inputs, params: request.params, signal });
}

function defaultParameter(parameter: DuckDbToolParameter) {
  if (parameter.default !== undefined) return parameter.default;
  if (!parameter.required) return;
  switch (parameter.type) {
    case 'number':
      return parameter.exclusiveMinimum !== undefined
        ? parameter.exclusiveMinimum + 1
        : (parameter.minimum ?? 0);
    case 'boolean':
      return false;
    case 'enum':
      return parameter.enumValues?.[0] ?? '';
    case 'string[]':
      return ['field'];
    case 'object[]':
      return [{ operation: 'count', outputColumn: 'match_count' }];
    default:
      return parameter.name === 'sql' ? 'SELECT * FROM input LIMIT 50' : 'field';
  }
}
function toolbox() {
  const tool = element<HTMLSelectElement>('tool');
  const params = element<HTMLTextAreaElement>('params');
  const search = element<HTMLInputElement>('search');
  function describe() {
    const definition = duckDbToolbox.get(tool.value);
    element('tool-description').textContent = definition?.description ?? '没有匹配的工具。';
    element('tool-inputs').textContent =
      definition?.inputs
        .map((input) => input.name + (input.required ? '（必需）' : '（可选）'))
        .join('、') ?? '';
    params.value = JSON.stringify(
      Object.fromEntries((definition?.parameters ?? []).map((p) => [p.name, defaultParameter(p)])),
      null,
      2,
    );
  }
  function list() {
    const tools = duckDbToolbox.search(search.value);
    tool.replaceChildren(...tools.map((def) => new Option(def.title, def.id)));
    if (!search.value) tool.value = 'centroid';
    describe();
  }
  search.oninput = list;
  tool.onchange = describe;
  list();
}
export function pageRequest(id: string): ToolRequest {
  switch (id) {
    case 'duckdb-query':
      return { tool: 'attributeFilter', params: { sql: value('sql') } };
    case 'duckdb-overlay':
      return { tool: value('operation') };
    case 'duckdb-buffer':
      return {
        tool: 'buffer',
        params: { distance: Number(value('distance')) },
        project: element<HTMLInputElement>('allow-geographic').checked,
      };
    case 'duckdb-spatial-aggregate-join':
      return {
        tool: 'spatialSummaryJoin',
        params: {
          predicate: 'contains',
          joinType: value('join-type'),
          aggregations: [
            { operation: 'count', outputColumn: 'match_count' },
            { operation: 'sum', field: 'sales', outputColumn: 'sales_total' },
            { operation: 'avg', field: 'score', outputColumn: 'score_avg' },
            { operation: 'min', field: 'sales', outputColumn: 'sales_min' },
            { operation: 'max', field: 'sales', outputColumn: 'sales_max' },
          ],
        },
      };
    case 'duckdb-toolbox': {
      const params: unknown = JSON.parse(value('params'));
      if (!params || typeof params !== 'object' || Array.isArray(params))
        throw new Error('参数必须为 JSON 对象。');
      return { tool: value('tool'), params: params as Record<string, unknown> };
    }
    default:
      throw new Error('未知工具：' + id);
  }
}
interface Entry {
  readonly id: string;
  readonly index: number;
  readonly layerId: string;
  readonly data: VectorDataset;
}
function selectDataset(entry: Entry): VectorDataset {
  return { ...entry.data, layers: [entry.data.layers[entry.index]!] };
}

export async function mountDuckDbWorkbench(id: string, spatial?: () => ToolRequest) {
  const sdk = await loadExampleRuntime();
  const map = await sdk.Emap.create({
    container: 'map',
    renderer: getExampleRenderer(),
    preset: editorExamplePreset(sdk),
  });
  map.addControl(new sdk.NavigationControl(), 'top-left');
  await installExampleMapUi(map, sdk);
  const runtime = new DuckDbRuntimeScope();
  const status = element('status');
  const run = element<HTMLButtonElement>('run');
  const parquet = id === 'duckdb-geoparquet-query';
  const aggregate = id === 'duckdb-spatial-aggregate-join';
  const target = document.querySelector<HTMLSelectElement>('#target,#target-layer,#input-layer');
  const mask = document.querySelector<HTMLSelectElement>('#mask-layer,#join-layer');
  const picked = document.getElementById('picked-attributes');
  const input = element<HTMLInputElement>(
    aggregate ? 'target-file' : target?.id === 'input-layer' ? 'input-file' : 'file',
  );
  const second = document.querySelector<HTMLInputElement>('#mask-file,#join-file');
  if (id === 'duckdb-toolbox') toolbox();
  const slots = new Map<HTMLInputElement, Entry[]>();
  const pending = new Map<HTMLInputElement, File>();
  const versions = new Map<HTMLInputElement, number>();
  const loading = new Set<HTMLInputElement>();
  const recovery = document.getElementById('crs-recovery');
  const apply = document.querySelector<HTMLButtonElement>('#crs-recovery-apply');
  let output: Entry[] = [];
  let generation = 0;
  let busy = false;
  let aborted = new AbortController();
  let cached: { file: File; session: Promise<DuckDbVectorQuery> } | undefined;
  let disposed = false;
  const coordinator = createDuckDbSpatialAggregateRunCoordinator(() => generation);

  function errorMessage(error: unknown) {
    status.textContent = error instanceof Error ? error.message : String(error);
  }
  function entries() {
    return [...(slots.get(input) ?? []), ...(slots.get(second!) ?? []), ...output];
  }
  function current(select: HTMLSelectElement | null) {
    return entries().find((entry) => entry.data.layers[entry.index]!.id === select?.value);
  }
  function refresh() {
    const ask = pending.keys().next().value;
    if (recovery) recovery.hidden = !ask;
    if (apply) apply.disabled = !ask || loading.has(ask);
    if (ask && recovery) {
      const prompt = (ask === input ? '输入数据' : 'Mask 数据') + '缺少坐标系，请填写 CRS。';
      element('crs-recovery-label').textContent = prompt;
    }
    const tool = parquet
      ? undefined
      : duckDbToolbox.get(
          spatial?.().tool ?? (id === 'duckdb-toolbox' ? value('tool') : pageRequest(id).tool),
        );
    const ready = parquet
      ? !!input.files?.length
      : !!current(target) && !!tool && (!tool.inputs[1]?.required || !!current(mask));
    run.disabled = busy || loading.size > 0 || !!ask || !ready;
  }
  function populate(select: HTMLSelectElement | null, items: Entry[], preferred?: Entry) {
    if (!select) return;
    const previous = select.value;
    select.replaceChildren(
      ...items.map(({ data, index }) => {
        const layer = data.layers[index]!;
        return new Option((data === output[0]?.data ? '输出 / ' : '') + layer.name, layer.id);
      }),
    );
    select.disabled = !items.length;
    if (preferred) select.value = preferred.data.layers[preferred.index]!.id;
    else if (items.some((entry) => entry.data.layers[entry.index]!.id === previous))
      select.value = previous;
  }
  function refreshLayers(preferOutput = false) {
    populate(
      target,
      spatial ? entries() : (slots.get(input) ?? []),
      preferOutput ? output[0] : undefined,
    );
    populate(mask, spatial ? entries() : (slots.get(second!) ?? []), slots.get(second!)?.[0]);
    refresh();
  }
  function showLayers() {
    if (!spatial) return;
    const visible = [current(target)];
    if (duckDbToolbox.require(spatial().tool).inputs.length > 1) visible.push(current(mask));
    for (const layer of map.getLayers()) {
      const group = entries().filter((entry) => entry.id === layer.source);
      if (group.length)
        map.setLayerVisibility(
          layer.id,
          visible.some((e) => e && e.id === layer.source && e.layerId === layer['source-layer']),
        );
    }
    if (picked) picked.textContent = '点击地图查看属性';
  }
  function invalidate() {
    generation++;
    aborted.abort();
    aborted = new AbortController();
    busy = false;
  }
  async function remove(items: Entry[]) {
    for (const sourceId of new Set(items.map((e) => e.id)))
      await unloadExampleSource(map, sourceId);
  }
  async function register(data: VectorDataset, isCurrent: () => boolean) {
    if (!isCurrent()) return;
    const sourceId = crypto.randomUUID();
    const cleanup = () => unloadExampleSource(map, sourceId);
    try {
      const source = await loadExampleVector(map, sourceId, data, { format: 'native', fit: false });
      const layers = source.getLayers();
      if (!isCurrent()) {
        await cleanup();
        return;
      }
      await fitExampleSource(map, sourceId);
      return {
        source: data.layers.map((_, index) => ({
          id: sourceId,
          index,
          data,
          layerId: layers[index]!.id,
        })),
        cleanup,
      };
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
  async function load(control: HTMLInputElement, file: File, forced?: string) {
    const version = (versions.get(control) ?? 0) + 1;
    versions.set(control, version);
    const active = () => !disposed && versions.get(control) === version;
    invalidate();
    loading.add(control);
    pending.delete(control);
    const replaced = slots.get(control) ?? [];
    slots.delete(control);
    const old = output;
    output = [];
    refreshLayers();
    try {
      await remove([...replaced, ...old]);
      const sourceId = crypto.randomUUID();
      const crs = forced || (id === 'duckdb-buffer' ? value('crs') : undefined);
      const data = await sdk.readVector(file, {
        id: sourceId,
        name: file.name,
        sourceId,
        layerId: crypto.randomUUID(),
        crs: crs ? sdk.parseCRS(crs) : undefined,
      });
      if (!active()) return;
      if (!data.info.crs || data.info.crs.type === 'unknown') {
        if (!recovery) throw new Error('无法确定数据坐标系。');
        pending.set(control, file);
        status.textContent = '请指定数据坐标系。';
        return;
      }
      const registration = await register(data, active);
      if (!registration) return;
      if (!active()) {
        await registration.cleanup();
        return;
      }
      slots.set(control, registration.source);
      refreshLayers();
      showLayers();
      const firstSource = slots.get(input)?.[0];
      const other = second && slots.get(second)?.[0];
      if (
        firstSource &&
        other &&
        firstSource.data.info.crs?.coordinateSystem === other.data.info.crs?.coordinateSystem
      ) {
        const bounds = map.getSource(firstSource.id)?.getBounds();
        const next = map.getSource(other.id)?.getBounds();
        if (bounds && next) {
          map.fitBounds([
            Math.min(bounds[0], next[0]),
            Math.min(bounds[1], next[1]),
            Math.max(bounds[2], next[2]),
            Math.max(bounds[3], next[3]),
          ]);
          map.setInitialExtent();
        }
      }
      status.textContent = '已加载 ' + file.name + '。';
    } catch (error) {
      if (active()) {
        if (forced) pending.set(control, file);
        errorMessage(error);
      }
    } finally {
      if (active()) {
        loading.delete(control);
        refresh();
      }
    }
  }
  if (apply)
    apply.onclick = async () => {
      const slot = pending.keys().next().value;
      if (!slot || loading.has(slot)) return;
      const crs = value('crs-recovery-input');
      if (!crs) return;
      await load(slot, pending.get(slot)!, crs);
    };
  async function release() {
    try {
      await closeFile();
    } finally {
      await runtime.dispose();
    }
  }
  async function closeFile() {
    const old = cached;
    cached = undefined;
    if (old) await (await old.session).close();
  }
  async function query(runtime: DuckDbRuntime, signal: AbortSignal) {
    const file = input.files![0]!;
    const options = {
      sql: value('sql'),
      layerName: value('layer-name'),
      geometryColumn: value('geometry-column') || undefined,
    };
    const open = async () => openDuckDbVectorQuery(runtime, await file.arrayBuffer());
    const reuse = value('entrypoint') === 'session';
    if (!reuse || cached?.file !== file) await closeFile();
    signal.throwIfAborted();
    if (!cached) cached = { file, session: open() };
    const session = cached;
    try {
      const data = await (await session.session).query(options);
      const crs = value('output-crs');
      if (crs) data.info.crs = sdk.parseCRS(crs);
      return data;
    } catch (error) {
      if (cached === session) cached = undefined;
      await session.session.then(
        (s) => s.close(),
        () => undefined,
      );
      throw error;
    } finally {
      if (!reuse && cached === session) await closeFile();
    }
  }
  for (const control of [input, second]) {
    if (!control) continue;
    control.onchange = async () => {
      const file = control.files?.[0];
      if (!file) return;
      if (!parquet) {
        await load(control, file);
        return;
      }
      invalidate();
      try {
        await closeFile();
        status.textContent = '已选择 ' + file.name;
      } catch (error) {
        errorMessage(error);
      }
      refresh();
    };
  }
  for (const field of document.querySelectorAll('select,textarea,input:not([type="file"])')) {
    const change = () => {
      invalidate();
      refresh();
      showLayers();
    };
    field.addEventListener('change', change);
    field.addEventListener('input', change);
  }
  run.onclick = async () => {
    if (run.disabled) return;
    const signal = aborted.signal;
    const selected = [current(target), current(mask)].filter((entry): entry is Entry => !!entry);
    busy = true;
    run.disabled = true;
    status.textContent = 'DuckDB-Wasm 正在处理…';
    await coordinator.run({
      getRuntime: () => runtime.get(),
      execute: async (runtime) => {
        if (parquet) return query(runtime, signal);
        const request = spatial?.() ?? pageRequest(id);
        const datasets = selected.map(selectDataset);
        if (
          request.tool === 'spatialRelation' &&
          request.params?.predicate === 'distance' &&
          selected[0] === selected[1]
        )
          throw new Error('请选择不同的参照图层。');
        if (id === 'duckdb-buffer' && datasets[0])
          datasets[0].info = { ...datasets[0].info, crs: sdk.parseCRS(value('crs')) };
        const data = await executeTool(runtime, request, datasets, signal);
        const name = document.querySelector<HTMLInputElement>('#output-layer')?.value.trim();
        if (name && data.layers[0]) data.layers[0].name = name;
        return data;
      },
      register,
      publish({ dataset, registration }) {
        const stale = output;
        output = registration.source;
        refreshLayers(true);
        if (spatial) showLayers();
        else
          for (const layer of map.getLayers())
            if (entries().some((e) => e.id === layer.source))
              map.setLayerVisibility(layer.id, layer.source === output[0]?.id);
        const layer = dataset.layers[0]!;
        const summary = document.getElementById('result-summary');
        if (summary)
          summary.textContent =
            layer.data
              ?.getRecords()
              .slice(0, 100)
              .map((row) => JSON.stringify(row))
              .join('\n') || '无记录';
        status.textContent = layer.name + ' 完成，共 ' + layer.featureIds.length + ' 条。';
        void remove(stale).catch(errorMessage);
      },
      publishError: errorMessage,
      finish() {
        busy = false;
        refresh();
      },
    });
  };
  if (picked) {
    const container = element('map');
    container.addEventListener('click', (event) => {
      const rect = container.getBoundingClientRect();
      const hit = map
        .queryFeatures([event.clientX - rect.left, event.clientY - rect.top])
        .find((hit) => hit.kind === 'vector');
      map.selection.set(hit ? [hit.feature] : []);
      picked.textContent = hit
        ? JSON.stringify(map.getProperties(hit.feature), null, 2)
        : '未命中要素';
    });
  }
  window.addEventListener(
    'pagehide',
    () => {
      disposed = true;
      invalidate();
      void release().catch(errorMessage);
    },
    { once: true },
  );
  refresh();
  await autoLoadExampleFixtures(id);
  if (parquet && !run.disabled) run.click();
}
