import type { MapInstance, Source, SourceLayerRef } from '@mapseekai/emap';
import { getExampleRenderer } from './renderer-choice';
import {
  analysisExamplePreset,
  editorExamplePreset,
  installExampleMapUi,
  loadExampleVector,
  loadExampleRuntime,
  autoLoadExampleFixtures,
} from './example-runtime';

/** Each workbench owns its map and its upload request. */
export async function dataEditor(mode: 'edit' | 'analysis' = 'edit') {
  const emap = await loadExampleRuntime();
  const map = await emap.Emap.create({
    container: 'map',
    renderer: getExampleRenderer(),
    preset: mode === 'analysis' ? analysisExamplePreset(emap) : editorExamplePreset(emap),
  });
  map.addControl(new emap.NavigationControl(), 'top-left');
  map.addControl(new emap.HistoryControl(), 'top-left');
  await installExampleMapUi(map, emap);
  window.addEventListener('pagehide', () => void map.dispose(), { once: true });
  return { map, emap };
}

/** Route asynchronous failures to the status region used by the starter-data UI. */
export function report(error: unknown) {
  const status = document.getElementById('status');
  if (!status) throw error;
  status.textContent = '错误：' + (error instanceof Error ? error.message : String(error));
  status.dataset.state = 'error';
}

export function layerOptions(source: Source, select: HTMLSelectElement) {
  const current = select.value;
  const layers = source.getLayers();
  select.replaceChildren(
    ...layers.map((layer) => new Option(layer.name + ' (' + layer.geometry_type + ')', layer.id)),
  );
  if (layers.some((layer) => layer.id === current)) select.value = current;
  return layers.length;
}

export function selectedLayer(
  map: MapInstance,
  sourceId: string,
  select: HTMLSelectElement,
): SourceLayerRef {
  const dataLayerId = select.value;
  if (
    !map
      .getSource(sourceId)
      ?.getLayers()
      .some((layer) => layer.id === dataLayerId)
  )
    throw new Error('请选择目标图层。');
  return { sourceId, dataLayerId };
}

/** Wire uploads before dispatching the fixture so both use the same code and visible errors. */
export async function bindFileInput(
  map: MapInstance,
  example: string,
  sourceId: string,
  after: (source: Source, file: File) => void | Promise<void>,
) {
  const input = document.querySelector<HTMLInputElement>('#file-input');
  const status = document.getElementById('status');
  if (!input || !status) throw new Error('缺少文件或状态控件。');
  let pending: Promise<void> | undefined;
  async function load(file: File) {
    if (!input || !status) return;
    input.disabled = true;
    status.textContent = '正在加载 ' + file.name + '…';
    status.dataset.state = 'loading';
    try {
      const source = await loadExampleVector(map, sourceId, file);
      status.textContent = '已加载 ' + file.name + '。';
      await after(source, file);
      status.dataset.state = 'ready';
    } catch (error) {
      report(error);
    } finally {
      input.disabled = false;
      input.value = '';
    }
  }
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    if (file) pending = load(file);
  });
  await autoLoadExampleFixtures(example);
  await pending;
}
