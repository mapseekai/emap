import { getExampleRenderer } from './renderer-choice';
import { monitorExampleMap } from './performance-render-source';
import { Context, type Component } from 'cordis';
import cordisPackage from 'cordis/package.json';
import type { DuckDbVectorOptions } from '@mapseekai/emap/duckdb';
import type { VectorDataset } from '@mapseekai/emap/data';
import {
  analysisExamplePreset,
  loadExampleArrow,
  loadExampleVector,
  loadExampleRuntime,
  fixtureUrl,
} from './example-runtime';

declare module 'cordis' {
  interface Context {
    demoFormats: { geoarrow: typeof import('@mapseekai/emap/arrow').exportGeoArrow };
    demoDuckDbTools: ReadonlyMap<string, (options: DuckDbVectorOptions) => Promise<VectorDataset>>;
  }
}

export async function mountCordisRuntimeDemo(
  focus: 'install' | 'capability' = 'install',
): Promise<void> {
  const optional = <T extends HTMLElement>(id: string): T | null =>
    document.getElementById(id) as T | null;
  const element = <T extends HTMLElement>(id: string): T => {
    const node = optional<T>(id);
    if (!node) throw new Error(`Missing demo element: ${id}`);
    return node;
  };
  const emap = await loadExampleRuntime();
  const { inspectContext, inspectServices, settleContext, invokeAgentTool } = emap;
  const workspace = await emap.createWorkspace({ preset: analysisExamplePreset(emap) });
  const map = await emap.createEditor({
    workspace,
    renderer: getExampleRenderer(),
    container: 'map',
    preset: analysisExamplePreset(emap),
  });
  monitorExampleMap(map, document);
  await map.addControl(new emap.NavigationControl(), 'top-left');
  const definitions = new Map<string, Component>([['map.navigation', emap.navigationPlugin]]);
  const scopes = [map.ctx, workspace.ctx];
  const inspect = () => scopes.flatMap((context) => inspectContext(context));
  const fibers = () =>
    scopes.flatMap((ctx) => [...ctx.registry.values()].flatMap((runtime) => [...runtime.fibers]));
  const action = element('action-state');
  const pluginSearch = optional<HTMLInputElement>('plugin-search');
  const capabilitySearch = optional<HTMLInputElement>('capability-search');
  let selectedName = 'map.navigation';
  let busy = false;
  let closed = false;
  let loadVersion = 0;
  let pointLayerId: string | undefined;
  const safe = (name: string) => definitions.has(name);

  function report(message: string, error = false): void {
    action.dataset.state = error ? 'error' : 'ready';
    action.textContent = message;
  }

  function capabilities(): void {
    const target = optional('capability-list');
    const search = optional<HTMLInputElement>('capability-search');
    if (!target || !search) return;
    const results = map.operations.search(search.value);
    target.replaceChildren();
    for (const item of results.slice(0, 50)) {
      const row = document.createElement('div');
      row.className = 'runtime-row';
      const name = document.createElement('code');
      name.textContent = item.id;
      const effects = document.createElement('span');
      effects.textContent = (item.effects ?? ['read']).join(', ');
      row.append(name, effects);
      target.append(row);
    }
    if (!results.length) target.textContent = '没有匹配的能力';
  }

  function refresh(): void {
    if (closed) return;
    const records = inspect();
    const services = scopes.flatMap((context) => inspectServices(context));
    const pluginsMetric = optional('metric-plugins');
    if (pluginsMetric) pluginsMetric.textContent = String(records.length);
    const activeMetric = optional('metric-active');
    if (activeMetric) {
      activeMetric.textContent = String(records.filter((item) => item.state === 'ACTIVE').length);
    }
    const capabilityMetric = optional('metric-capabilities');
    if (capabilityMetric)
      capabilityMetric.textContent = String(
        map.operations.list().length + (workspace.ctx.get('demoDuckDbTools')?.size ?? 0),
      );
    const formatMetric = optional('metric-formats');
    const formats = map.ctx.get('demoFormats');
    if (formatMetric) formatMetric.textContent = String(Object.keys(formats ?? {}).length);
    const preview = optional<HTMLButtonElement>('preview-arrow');
    if (preview) preview.disabled = busy || !formats;
    const serviceState = optional('service-state');
    if (serviceState) {
      const database = workspace.ctx.get('duckDb');
      serviceState.textContent = [
        `MapLibre：${map.services.get('basemap') ? '已安装' : '未安装'}`,
        `DuckDB：${database ? (database.peek() ? '已初始化' : '已安装，尚未初始化') : '未安装'}`,
        `服务：${services.filter((item) => item.state === 'ACTIVE').length}`,
      ].join(' · ');
    }
    const list = optional('plugin-list');
    if (list && pluginSearch) {
      list.replaceChildren();
      const query = pluginSearch.value.toLowerCase();
      for (const item of records.filter((item) => item.name.toLowerCase().includes(query))) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'runtime-row';
        row.dataset.selected = String(item.name === selectedName);
        row.dataset.pluginName = item.name;
        const name = document.createElement('code');
        name.textContent = item.name;
        const state = document.createElement('span');
        state.textContent = item.state;
        row.append(name, state);
        row.addEventListener('click', () => {
          selectedName = item.name;
          refresh();
        });
        list.append(row);
      }
      const selected = records.find((item) => item.name === selectedName);
      const selectedId = optional('selected-id');
      if (selectedId) selectedId.textContent = selectedName;
      const selectedStatus = optional('selected-status');
      if (selectedStatus) {
        selectedStatus.textContent = selected
          ? `#${selected.uid} · ${selected.state}`
          : '未安装（Fiber 已 Dispose）';
      }
      const requires = optional('selected-requires');
      if (requires) {
        requires.textContent =
          selected?.inject
            .map((name) => {
              const provider = services.find((service) => service.name === name);
              return `${name} → ${provider?.owner ?? '等待 Provider'}`;
            })
            .join('\n') || '—';
      }
      const provides = optional('selected-provides');
      if (provides) provides.textContent = selected?.provides.join('\n') || '—';
      const effects = optional('selected-effects');
      if (effects) effects.textContent = selected ? JSON.stringify(selected.effects, null, 2) : '—';
      const dispose = optional<HTMLButtonElement>('dispose-plugin');
      if (dispose) dispose.disabled = busy || !selected || !safe(selectedName);
      const restart = optional<HTMLButtonElement>('restart-plugin');
      if (restart) restart.disabled = busy || !selected || !safe(selectedName);
      const reinstall = optional<HTMLButtonElement>('reinstall-plugin');
      if (reinstall) {
        reinstall.disabled =
          busy || !!selected || !definitions.has(selectedName) || !safe(selectedName);
      }
    }
    for (const [button, name] of [
      ['install-maplibre', 'emap.basemap.maplibre'],
      ['install-arrow', 'example.arrow'],
      ['install-duckdb', 'provider.duckdb'],
    ]) {
      const node = optional<HTMLButtonElement>(button);
      if (node) node.disabled = busy || records.some((item) => item.name === name);
    }
    const invoke = optional<HTMLButtonElement>('invoke-read');
    if (invoke) invoke.disabled = busy || !pointLayerId;
    capabilities();
  }

  function run(id: string, task: () => Promise<void>): void {
    const button = optional<HTMLButtonElement>(id);
    if (!button) return;
    button.addEventListener('click', () => {
      void (async () => {
        if (busy || closed) return;
        const version = loadVersion;
        busy = true;
        refresh();
        try {
          await task();
          await Promise.all(scopes.map((context) => settleContext(context)));
        } catch (error) {
          if (!closed && version === loadVersion) {
            report(error instanceof Error ? error.message : String(error), true);
          }
        } finally {
          busy = false;
          refresh();
        }
      })().catch((error: unknown) => console.error(error));
    });
  }

  run('dispose-plugin', async () => {
    const fiber = fibers().find((item) => (item.runtime?.name ?? item.name) === selectedName);
    if (!fiber || !safe(selectedName)) return;
    await fiber.dispose();
    report(`${selectedName} 已通过原生 Fiber.dispose() 卸载。数据源不会因此删除。`);
  });
  run('reinstall-plugin', async () => {
    const definition = definitions.get(selectedName);
    if (!definition || !safe(selectedName)) return;
    await (selectedName === 'provider.duckdb' ? workspace : map).use(definition).ready;
    report(`${selectedName} 已创建新的 Cordis Fiber。`);
  });
  run('restart-plugin', async () => {
    const fiber = fibers().find((item) => (item.runtime?.name ?? item.name) === selectedName);
    if (!fiber || !safe(selectedName)) return;
    fiber.restart();
    await fiber;
    report(`${selectedName} 已执行原生 Fiber.restart()。`);
  });
  run('install-maplibre', async () => {
    const plugin = emap.mapLibreBasemapPlugin();
    definitions.set(plugin.name!, plugin);
    await map.use(plugin).ready;
    selectedName = plugin.name!;
    report('MapLibre 底图服务已安装。');
  });
  run('install-arrow', async () => {
    const arrow = await loadExampleArrow();
    const plugin = emap.defineComponent({
      name: 'example.arrow',
      apply(ctx) {
        ctx.provide('demoFormats', { geoarrow: arrow.exportGeoArrow });
      },
    });
    definitions.set(plugin.name!, plugin);
    await map.use(plugin).ready;
    selectedName = plugin.name!;
    report('Arrow 已安装。点击预览，使用示例数据生成 GeoArrow 文件。');
  });
  run('preview-arrow', async () => {
    const formats = map.ctx.get('demoFormats');
    if (!formats) return;
    const response = await fetch(fixtureUrl('fixtures/getting-started-points.geojson'));
    if (!response.ok) throw new Error(`Fixture HTTP ${response.status}`);
    const data = await emap.readVector(await response.json(), { id: 'runtime-demo' });
    const bytes = await formats.geoarrow(data);
    report(`GeoArrow · ${bytes.byteLength} 字节`);
  });
  run('install-duckdb', async () => {
    const { duckDbPlugin, duckDbToolIds } = await import('@mapseekai/emap/duckdb');
    const provider = duckDbPlugin();
    if (!definitions.has(provider.name!)) {
      await workspace.ctx.use(
        emap.defineComponent({
          name: 'capability.duckdb.tools',
          inject: ['duckDbProcessing'],
          apply(ctx) {
            const tools = new Map(
              duckDbToolIds.map(
                (id) =>
                  [
                    id,
                    (options: DuckDbVectorOptions) => ctx.duckDbProcessing.execute(id, options),
                  ] as const,
              ),
            );
            ctx.provide('demoDuckDbTools', tools);
          },
        }),
      );
    }
    definitions.set(provider.name!, provider);
    await workspace.use(provider).ready;
    selectedName = provider.name!;
    report('已向工作区注册 DuckDB 计算后端，首次执行时加载。');
  });
  run('invoke-read', async () => {
    const version = loadVersion;
    const source = map.getSource('runtime-demo');
    const bounds = source?.getBounds();
    if (!source || !pointLayerId || !bounds) throw new Error('请先加载包含点图层的 GeoJSON 文件。');
    const result = await invokeAgentTool(map.operations, {
      id: 'features.range',
      version: 1,
      input: { layer: { sourceId: source.id, dataLayerId: pointLayerId }, bounds },
    });
    if (closed || version !== loadVersion) return;
    element('capability-result').textContent = JSON.stringify(
      { ...result.content, value: map.getDisplayCRS().coordinateSystem },
      null,
      2,
    );
    report('Agent 已查询当前数据范围内的点要素。');
  });
  optional('refresh')?.addEventListener('click', refresh);
  pluginSearch?.addEventListener('input', refresh);
  capabilitySearch?.addEventListener('input', capabilities);

  async function load(file: File): Promise<void> {
    const version = ++loadVersion;
    const fixture = element('fixture-state');
    const result = element('capability-result');
    pointLayerId = undefined;
    fixture.textContent = '';
    report(`正在加载 ${file.name}…`);
    result.textContent = '';
    refresh();
    try {
      const source = await loadExampleVector(map, 'runtime-demo', file);
      if (closed || version !== loadVersion) return;
      const layers = source.getLayers();
      const layer = layers.find((item) => item.geometry_type === 'point' && item.featureCount > 0);
      fixture.textContent = `${file.name} · ${layers.length} 个数据图层`;
      if (!layer || !source.getBounds()) {
        result.textContent = 'features.range 需要非空点图层，请选择包含点要素的 GeoJSON 文件。';
        report(result.textContent);
        return;
      }
      pointLayerId = layer.id;
      result.textContent = 'features.range';
      report(`已选择点图层 ${layer.name}，可以查询要素数量。`);
      refresh();
    } catch (error) {
      if (closed || version !== loadVersion) return;
      fixture.textContent = `${file.name} · 加载失败`;
      report(String(error), true);
    }
  }
  const fileInput = optional<HTMLInputElement>('file-input');
  fileInput?.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) void load(file);
  });

  if (fileInput) {
    const response = await fetch(fixtureUrl('fixtures/getting-started-points.geojson'));
    if (!response.ok) throw new Error(`Fixture HTTP ${response.status}`);
    await load(
      new File([await response.arrayBuffer()], 'getting-started-points.geojson', {
        type: 'application/geo+json',
      }),
    );
  }
  const summary = optional('preset-summary');
  if (summary) {
    const counts = (preset: string, instance: { ctx: Context }) => {
      const item = document.createElement('div');
      item.textContent = `${preset}: ${inspectContext(instance.ctx).length} Fibers · Canvas ${instance.ctx.get('rendering') ? '有' : '无'}`;
      summary.append(item);
    };
    counts('editor', map);
    const hidden = document.createElement('div');
    hidden.style.cssText = 'position:absolute;left:-9999px;top:0;width:320px;height:240px;';
    document.body.append(hidden);
    try {
      for (const preset of ['viewer', 'headless', 'empty'] as const) {
        const instance =
          preset === 'viewer'
            ? await emap.createViewer({ renderer: getExampleRenderer(), container: hidden })
            : await emap.createWorkspace({ preset: preset === 'empty' ? {} : emap.headlessPreset });
        try {
          counts(preset, instance);
        } finally {
          await instance.dispose();
        }
      }
    } finally {
      hidden.remove();
    }
  }

  const proof = element('runtime-proof');
  proof.textContent = `cordis@${cordisPackage.version} · Context.is(map.ctx) = ${Context.is(map.ctx)} · 原生 Context / Fiber`;
  proof.dataset.state = Context.is(map.ctx) ? 'ready' : 'error';
  Object.assign(window, { emapHarness: { map, inspect: () => inspect() } });
  window.addEventListener('resize', () => {
    if (!closed) map.resize();
  });
  window.addEventListener(
    'pagehide',
    () => {
      closed = true;
      void (async () => {
        try {
          await map.dispose();
        } finally {
          await workspace.dispose();
        }
      })().catch((error: unknown) => console.error(error));
    },
    { once: true },
  );
  if (focus === 'install') {
    report('Cordis 已就绪。先选中 map.navigation，依次测试 Dispose、重新安装、Restart。');
  }
  refresh();
}
