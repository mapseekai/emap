import { EXAMPLE_FEATURE_COLOR, EXAMPLE_FILL_OPACITY } from '../example-map-style';
import type { MapInstance, LayerSpecification } from '@mapseekai/emap';
import { compileSymbolStyle } from '../../../../src/engine/map/symbol';
import { autoLoadExampleFixtures, unloadExampleSource, fitExampleSource } from '../example-runtime';
import { installIconControls, presets } from './icon-controls';
import { installLabelControls } from './label-controls';
import type { SymbolControlTarget } from './target';

const status = document.getElementById('status')!;
function setStatus(message: string, state: string): void {
  status.textContent = message;
  status.dataset.state = state;
}

export async function mountSymbolStyleExample(map: MapInstance): Promise<void> {
  const example = document.body.dataset.symbolExample!;
  const labels = example === 'labels';
  const fields = new Map<string, string[]>();
  let revision = 0;
  let generation = 0;
  let sourceId: string | null = null;
  let disposed = false;
  const target: SymbolControlTarget = {
    getLayers: () =>
      map
        .getLayers()
        .filter((layer) => layer.type !== 'raster')
        .map((layer) =>
          layer.symbol ? { ...layer, ...compileSymbolStyle(layer.symbol, layer.type) } : layer,
        ),
    getLabelFields: (id) => fields.get(id) ?? [],
    get labelControlRevision() {
      return String(revision);
    },
    setLayerSymbol(id, symbol) {
      map.setSymbol(id, symbol ?? undefined);
      revision++;
    },
    setLayerVisibility(id, visibility) {
      map.setLayerVisibility(id, visibility === 'visible');
      revision++;
    },
  };
  const controls = (labels ? installLabelControls : installIconControls)(
    document.getElementById('symbol-controls')!,
    target,
    () => controls.refresh(),
  );
  document.querySelector<HTMLDetailsElement>('.emap-symbol-settings')!.open = true;

  const lifetime = new AbortController();
  async function load(file: File): Promise<void> {
    const current = ++generation;
    const id = `symbols-${current}`;
    let added = false;
    setStatus(`正在加载 ${file.name}…`, 'loading');
    try {
      await map.addSource(id, { type: 'vector', data: file });
      added = true;
      if (disposed || current !== generation) {
        if (!disposed) await unloadExampleSource(map, id);
        return;
      }
      const source = map.getSource(id);
      if (!source) throw new Error('载入的数据源已释放。');
      const layers: LayerSpecification[] = [];
      const nextFields = new Map<string, string[]>();
      source.getLayers().forEach((layer, index) => {
        const geometry = layer.geometry_type;
        if (geometry === 'table' || (!labels && geometry !== 'point')) return;
        const layerId = `${id}-${index}`;
        const names = map.sources
          .getFields({ sourceId: id, dataLayerId: layer.id })
          .map((field) => field.name);
        const field = names.find((name) => /^(name|名称|名字|label)$/i.test(name)) ?? names[0];
        nextFields.set(layerId, [...names]);
        layers.push({
          id: layerId,
          source: id,
          'source-layer': layer.id,
          type: geometry === 'point' ? 'circle' : geometry === 'polygon' ? 'fill' : 'line',
          paint:
            geometry === 'point'
              ? { 'circle-radius': 6, 'circle-color': EXAMPLE_FEATURE_COLOR }
              : geometry === 'polygon'
                ? { 'fill-color': EXAMPLE_FEATURE_COLOR, 'fill-opacity': EXAMPLE_FILL_OPACITY }
                : { 'line-color': EXAMPLE_FEATURE_COLOR, 'line-width': 2 },
          symbol: labels
            ? {
                layout: field ? { 'text-field': ['get', field], 'text-size': 16 } : {},
                paint: {
                  'text-color': '#243447',
                  'text-halo-color': '#ffffff',
                  'text-halo-width': 1.5,
                },
              }
            : {
                images: { marker: { url: presets.pin, size: 32 } },
                layout: { 'icon-image': 'marker', 'icon-size': 1, 'icon-anchor': 'bottom' },
              },
        } as LayerSpecification);
      });
      if (!layers.length)
        throw new Error(
          labels ? '文件中没有可显示的点、线或面。' : '文件中没有点图层，请选择包含点要素的文件。',
        );
      for (const layer of layers) map.addLayer(layer);
      await fitExampleSource(map, id);
      if (sourceId) await unloadExampleSource(map, sourceId);
      sourceId = id;
      fields.clear();
      for (const [key, value] of nextFields) fields.set(key, value);
      revision++;
      controls.refresh();
      setStatus(
        `${file.name} · ${layers.length} 个图层 · 可实时调整${labels ? '注记' : '图标'}样式`,
        'ready',
      );
    } catch (error) {
      if (!disposed && added && sourceId !== id) await unloadExampleSource(map, id);
      if (!disposed && current === generation)
        setStatus(error instanceof Error ? error.message : String(error), 'error');
    }
  }
  document.getElementById('file-input')!.addEventListener(
    'change',
    (event) => {
      const file = (event.target as HTMLInputElement).files?.[0];
      if (file) void load(file);
    },
    { signal: lifetime.signal },
  );
  window.addEventListener(
    'pagehide',
    () => {
      disposed = true;
      generation++;
      lifetime.abort();
      controls.dispose();
      void map.dispose();
    },
    { once: true },
  );
  await autoLoadExampleFixtures(example);
}
