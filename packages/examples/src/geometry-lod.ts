import { EXAMPLE_FEATURE_COLOR, EXAMPLE_FILL_OPACITY } from './example-map-style';
import type { MapInstance, LayerSpecification } from '@mapseekai/emap';
import { autoLoadExampleFixtures, fitExampleSource, unloadExampleSource } from './example-runtime';

export async function mountGeometryLodExample(
  map: MapInstance,
  runtime: typeof globalThis.emap,
): Promise<void> {
  const enabled = document.querySelector<HTMLInputElement>('#geometry-lod')!;
  const screenFiltering = document.querySelector<HTMLInputElement>('#screen-path-filtering')!;
  const tolerance = document.querySelector<HTMLInputElement>('#pixel-tolerance')!;
  const status = document.getElementById('status')!;
  const stats = document.getElementById('geometry-stats')!;
  const lifetime = new AbortController();
  let source: string | undefined;
  let sourceName = '';
  let generation = 0;
  let disposed = false;
  let loading = false;
  let loadController: AbortController | undefined;
  let statsTimer: number | undefined;

  function updateStats() {
    if (!source || disposed || loading) return;
    const data = map.geometryStats(source);
    if (!data) {
      stats.textContent = '';
      delete stats.dataset.original;
      delete stats.dataset.displayed;
      delete stats.dataset.source;
      delete stats.dataset.generation;
      return;
    }
    if (stats.dataset.source === source && stats.dataset.generation === String(data.generation))
      return;
    stats.dataset.source = source;
    const { original, displayed } = data;
    stats.textContent =
      '原始顶点 ' +
      original.toLocaleString() +
      ' · 显示顶点 ' +
      displayed.toLocaleString() +
      '（不含屏幕去重）';
    stats.dataset.original = String(original);
    stats.dataset.displayed = String(displayed);
    stats.dataset.generation = String(data.generation);
  }

  function queueStats(): void {
    if (statsTimer !== undefined || disposed) return;
    statsTimer = window.setTimeout(() => {
      statsTimer = undefined;
      updateStats();
    }, 150);
  }

  function apply(updateStatus = true): void {
    if (disposed || loading) return;
    tolerance.disabled = !enabled.checked;
    if (enabled.checked && !tolerance.reportValidity()) return;
    try {
      map.setGeometryLod(enabled.checked ? { pixelTolerance: Number(tolerance.value) } : false);
      if (source && updateStatus) {
        status.textContent = sourceName + ' · 可独立调整几何简化与屏幕去重';
        status.dataset.state = 'ready';
      }
    } catch (error) {
      enabled.checked = false;
      tolerance.disabled = true;
      map.setGeometryLod(false);
      status.textContent = error instanceof Error ? error.message : String(error);
      status.dataset.state = 'error';
    }
    queueStats();
  }

  function applyScreenFiltering(): void {
    map.setScreenPathFiltering(screenFiltering.checked);
  }

  async function load(file: File): Promise<void> {
    const current = ++generation;
    loadController?.abort();
    const controller = (loadController = new AbortController());
    const id = `geometry-${current}`;
    let added = false;
    loading = true;
    status.textContent = `正在加载 ${file.name}…`;
    status.dataset.state = 'loading';
    try {
      const layers = document
        .querySelector<HTMLInputElement>('#gpkg-layers')!
        .value.split(',')
        .map((name) => name.trim())
        .filter(Boolean);
      const base = new URL(import.meta.env.BASE_URL, location.href);
      const next = await runtime.readVector(file, {
        id,
        name: file.name,
        sourceId: id,
        layerId: id + '-data',
        signal: controller.signal,
        ...(/\.gpkg$/i.test(file.name)
          ? {
              geoPackageWasmUrl: new URL('sql-wasm.wasm', base).href,
              geoPackage: {
                workerUrl: new URL('emap-geopackage-worker.js', base).href,
                layers: layers.length ? layers : undefined,
                onProgress: (progress) => {
                  if (!disposed && current === generation)
                    status.textContent =
                      file.name +
                      ' · ' +
                      progress.phase +
                      ' · ' +
                      (progress.table ?? '') +
                      ' · ' +
                      progress.rows.toLocaleString() +
                      ' 条';
                },
              },
            }
          : {}),
      });
      if (disposed || current !== generation) return;
      if (
        !next.layers.some(
          (layer) => layer.geometry_type === 'polyline' || layer.geometry_type === 'polygon',
        )
      )
        throw new Error('请选择包含线或面的文件。');
      await map.addSource(id, { type: 'vector', format: 'native', data: next });
      added = true;
      if (disposed || current !== generation) {
        if (!disposed) await unloadExampleSource(map, id);
        return;
      }
      const published = map.getSource(id);
      if (!published) throw new Error('导入的数据源已不可用。');
      for (const [index, layer] of published.getLayers().entries()) {
        if (layer.geometry_type !== 'polyline' && layer.geometry_type !== 'polygon') continue;
        map.addLayer({
          id: `${id}-${index}`,
          source: id,
          'source-layer': layer.id,
          type: layer.geometry_type === 'polygon' ? 'fill' : 'line',
          paint:
            layer.geometry_type === 'polygon'
              ? {
                  'fill-color': EXAMPLE_FEATURE_COLOR,
                  'fill-opacity': EXAMPLE_FILL_OPACITY,
                  'line-color': EXAMPLE_FEATURE_COLOR,
                  'line-width': 1.5,
                }
              : { 'line-color': EXAMPLE_FEATURE_COLOR, 'line-width': 2 },
        } as LayerSpecification);
      }
      await fitExampleSource(map, id);
      controller.signal.throwIfAborted();
      if (source) await unloadExampleSource(map, source);
      source = id;
      sourceName = file.name;
      if (disposed || current !== generation) return;
      loading = false;
      apply();
      applyScreenFiltering();
    } catch (error) {
      if (!disposed && added && source !== id) await unloadExampleSource(map, id);
      if (!disposed && current === generation) {
        status.textContent = error instanceof Error ? error.message : String(error);
        status.dataset.state = 'error';
        loading = false;
        if (source) apply(false);
      }
    } finally {
      if (current === generation) {
        loading = false;
        queueStats();
      }
    }
  }

  for (const input of [enabled, tolerance])
    input.addEventListener('change', () => void apply(), { signal: lifetime.signal });
  screenFiltering.addEventListener('change', applyScreenFiltering, { signal: lifetime.signal });
  document.getElementById('reset-detail')!.addEventListener(
    'click',
    () => {
      enabled.checked = false;
      screenFiltering.checked = false;
      tolerance.value = '0.5';
      void apply();
      applyScreenFiltering();
    },
    { signal: lifetime.signal },
  );
  document.getElementById('fit')!.addEventListener(
    'click',
    () => {
      if (source) void fitExampleSource(map, source);
    },
    { signal: lifetime.signal },
  );
  document.getElementById('file-input')!.addEventListener(
    'change',
    (event) => {
      const file = (event.target as HTMLInputElement).files?.[0];
      if (file) void load(file);
    },
    { signal: lifetime.signal },
  );
  for (const event of ['move', 'resize', 'commit', 'render'] as const) map.on(event, queueStats);
  window.addEventListener(
    'pagehide',
    () => {
      disposed = true;
      generation++;
      loadController?.abort();
      lifetime.abort();
      if (statsTimer !== undefined) clearTimeout(statsTimer);
      for (const event of ['move', 'resize', 'commit', 'render'] as const)
        map.off(event, queueStats);
      void map.dispose();
    },
    { once: true },
  );
  apply();
  applyScreenFiltering();
  await autoLoadExampleFixtures('geometry-lod');
}
