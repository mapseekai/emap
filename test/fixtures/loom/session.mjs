import { composePresets, defineComponent, publish } from '@mapseekai/emap/runtime';
import { mapSnapshotPlugin } from '@mapseekai/emap/persistence';
import { createWorkspace } from '@mapseekai/emap/presets/headless';
import { createViewer } from '@mapseekai/emap/presets/viewer';

const productPlugin = defineComponent({
  name: 'loom.workflow',
  apply(ctx) {
    publish(ctx, 'loom.workflow', { bookmark: (map) => structuredClone(map.getCamera()) });
  },
});

const points = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      id: 'station',
      properties: { name: '西湖', passengers: 35 },
      geometry: { type: 'Point', coordinates: [120.14, 30.24] },
    },
    {
      type: 'Feature',
      id: 'wharf',
      properties: { name: '码头', passengers: 21 },
      geometry: { type: 'Point', coordinates: [120.16, 30.25] },
    },
  ],
};
const region = [120.11, 30.21, 120.2, 30.29];

/** The host selects product plugins. A borrowed SDK map is never disposed on panel unmount. */
export async function openSession({ left, right, preset, createEditor, borrowed, authorize }) {
  const plan = preset && composePresets(preset, { emap: [productPlugin, mapSnapshotPlugin] });
  const workspace = borrowed?.workspace ?? (await createWorkspace({ preset: plan, authorize }));
  const mounted = new Set();
  const listeners = new Set();
  const subscriptions = [];
  let info;
  let editor;
  let viewer;
  let releaseLink;
  let removeTool;
  let closed;
  let analysis;

  async function installAnalysis() {
    if (borrowed) throw new Error('请由工作区所有者安装分析插件');
    const [{ computePlugin }, { analysisPlugin }] = await Promise.all([
      import('@mapseekai/emap/compute'),
      import('@mapseekai/emap/analysis'),
    ]);
    const handles = [];
    try {
      for (const plugin of [computePlugin, analysisPlugin]) {
        const handle = workspace.use(plugin);
        handles.push(handle);
        await handle.ready;
      }
    } catch (error) {
      for (const handle of handles.reverse()) await handle.dispose();
      throw error;
    }
  }
  let sourceId = 'stations';

  function pointLayer(source) {
    if (!source?.capabilities.read || source.type !== 'vector') return;
    return source.getLayers().find((layer) => layer.geometry_type === 'point');
  }

  function draw(map) {
    const native = pointLayer(map.getSource(sourceId));
    if (!native || borrowed?.map === map) return;
    if (!map.getLayer('stations-dots')) {
      map.addLayer({
        id: 'stations-dots',
        type: 'circle',
        source: sourceId,
        'source-layer': native.id,
        paint: { 'circle-radius': 7, 'circle-color': map === editor ? '#197851' : '#3464ad' },
      });
    }
    map.setInitialExtent(region).resetView();
  }

  async function mountViewer() {
    if (viewer) return viewer;
    const map = await createViewer({
      workspace,
      container: right,
      plugins: [mapSnapshotPlugin],
      readOnly: true,
      renderer: 'canvas2d',
      autoResize: true,
    });
    mounted.add(map);
    try {
      draw(map);
      viewer = map;
      await refresh();
      return map;
    } catch (error) {
      await map.dispose();
      mounted.delete(map);
      throw error;
    }
  }

  async function unmountViewer() {
    releaseLink?.();
    releaseLink = undefined;
    if (!viewer) return;
    const current = viewer;
    viewer = undefined;
    refresh();
    await current.dispose();
    mounted.delete(current);
  }

  function publishInfo(next) {
    info = next;
    for (const notify of listeners) notify();
  }

  function refresh() {
    const active = editor.getLayer('stations-dots');
    if (active) sourceId = active.source;
    const source = editor.getSource(sourceId);
    const layer = pointLayer(source);
    const reference = layer && { sourceId, dataLayerId: layer.id };
    const fields = reference ? editor.sources.getFields(reference).map((field) => field.name) : [];
    const station = reference && editor.features.page(reference, { limit: 1 }).items[0];
    const version = reference && editor.sources.getVersion(sourceId);
    const next = {
      sourceId: reference?.sourceId,
      instanceId: editor.instanceId,
      reference,
      layers: editor
        .getSources()
        .filter(pointLayer)
        .map((entry) => entry.id),
      fields,
      station: station?.feature,
      passengers: station?.properties?.passengers,
      crs: editor.getDisplayCRS(),
      version,
      valid: !!version && editor.sources.isCurrent(version),
      status: source?.status,
      editable: false,
      access: reference ? '正在核验权限' : '不可读',
      canUndo: false,
      readOnly: editor.readOnly,
      viewerReadOnly: viewer?.readOnly,
      analysis:
        editor.workspace.services
          .get('operations')
          ?.list()
          .map((operation) => operation.id) ?? [],
    };
    const canEdit =
      reference && source.capabilities.edit && editor.workspace.services.has('mutation');
    if (!canEdit && reference) next.access = source.readOnly ? '只读' : '未安装编辑服务';
    publishInfo(next);
    if (!canEdit) return;
    // A newer layer, permission or revision invalidates this pending decision.
    const update = (editable, undo) => {
      if (info === next && !closed)
        publishInfo({
          ...next,
          editable,
          access: editable ? '可编辑' : '只读',
          canUndo: editable && !!undo,
          undo: editable ? undo : undefined,
        });
    };
    return Promise.all([
      editor.can('edit', { source: sourceId }),
      editor.workspace.services.get('history')?.peek('undo'),
    ]).then(([editable, undo]) => update(editable, undo), () => update(false));
  }

  function dispose() {
    listeners.clear();
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
    return (closed ??= (async () => {
      removeTool?.();
      releaseLink?.();
      const results = await Promise.allSettled([...mounted].reverse().map((map) => map.dispose()));
      mounted.clear();
      if (!borrowed) await workspace.dispose();
      const failed = results.filter((result) => result.status === 'rejected');
      if (failed.length)
        throw new AggregateError(
          failed.map((item) => item.reason),
          '地图释放失败',
        );
    })());
  }

  try {
    if (!borrowed) {
      await workspace.addSource(sourceId, { type: 'vector', data: points });
      await workspace.addSources([
        { id: 'stops', type: 'vector', data: points, target: { source: sourceId } },
        { id: 'independent', type: 'vector', data: points, target: 'new' },
      ]);
    }
    editor =
      borrowed?.map ??
      (await (createEditor ?? createViewer)({
        container: left,
        instanceId: 'loom-editor',
        workspace,
        preset: plan,
        renderer: 'canvas2d',
        autoResize: true,
      }));
    if (!borrowed) mounted.add(editor);
    if (!borrowed) {
      let running = false;
      const shortcut = async (event) => {
        if (running || event.defaultPrevented || event.repeat || event.altKey || event.shiftKey ||
            !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'z' ||
            event.target.closest('input,textarea,select,[contenteditable]') ||
            !info?.canUndo) return;
        event.preventDefault();
        running = true;
        try {
          await editor.undoAsync();
        } catch (error) {
          if (!closed) publishInfo({ ...info, access: error.message, canUndo: false, undo: undefined });
        } finally {
          running = false;
        }
      };
      left.addEventListener('keydown', shortcut);
      subscriptions.push(() => left.removeEventListener('keydown', shortcut));
    }
    if (borrowed) sourceId = editor.getLayer('stations-dots')?.source ?? sourceId;
    draw(editor);
    await mountViewer();
    for (const name of ['access-changed', 'sources', 'commit', 'crs', 'style']) {
      subscriptions.push(editor.on(name, refresh));
    }

    return {
      workspace,
      editor,
      get reference() {
        return info.reference;
      },
      subscribe(notify) {
        listeners.add(notify);
        return () => listeners.delete(notify);
      },
      selectSource(id) {
        if (borrowed) throw new Error('借用的视图由宿主管理图层');
        if (sourceId === id) return;
        if (!pointLayer(editor.getSource(id)) || (viewer && !pointLayer(viewer.getSource(id))))
          throw new Error('没有可显示的站点图层');
        if ([...mounted].some((map) => !map.getLayer('stations-dots')))
          throw new Error('当前视图不可读');
        sourceId = id;
        for (const map of mounted) {
          map.removeLayer('stations-dots');
          draw(map);
        }
        refresh();
      },
      get viewer() {
        return viewer;
      },
      current: () => info,
      mountViewer,
      unmountViewer,
      dispose,
      link() {
        releaseLink?.();
        if (!viewer) throw new Error('对照图尚未挂载');
        const receiver = viewer;
        const cancel = editor.on('move', ({ camera }) => receiver.jumpTo(camera));
        releaseLink = cancel;
        return () => {
          cancel();
          if (releaseLink === cancel) releaseLink = undefined;
        };
      },
      tool() {
        removeTool?.();
        const tool = editor.interactions;
        const unregister = tool.register({ id: 'loom-inspect', mode: 'exclusive' });
        let release;
        try {
          release = tool.acquire('loom-inspect');
        } catch (error) {
          unregister();
          throw error;
        }
        removeTool = () => {
          try {
            release();
          } finally {
            unregister();
          }
        };
        return removeTool;
      },
      advanced(change) {
        const service = editor.editing;
        const input = structuredClone(change);
        service.setTarget(info.reference);
        return service.advanced({ ...input, target: info.reference });
      },
      async inspectScope() {
        const layers = editor.sources.getFields(info.reference);
        const ids = editor
          .getSource(sourceId)
          .getLayers()
          .map((layer) => layer.id);
        return { ids, fields: layers, source: sourceId, crs: editor.getDisplayCRS() };
      },
      async enableAnalysis() {
        const target = info.reference;
        if (!target) throw new Error('当前站点不可读');
        const version = info.version;
        if (!editor.workspace.services.has('operations')) {
          analysis ??= installAnalysis().catch((error) => {
            analysis = undefined;
            throw error;
          });
          await analysis;
          await refresh();
        }
        if (sourceId !== target.sourceId || !editor.sources.isCurrent(version))
          throw new Error('站点数据已更新');
        return editor.workspace.services
          .require('operations')
          .run('features.range', { layer: target, bounds: region });
      },
      async summarize() {
        const tool = await import('./summary.mjs');
        const registration = workspace.use(tool.hostSummary);
        try {
          await registration.ready;
          return await workspace.services.require('loom.summary').describe(editor, info.reference);
        } finally {
          await registration.dispose();
        }
      },
      async copyPresentation() {
        if (!viewer) throw new Error('请先挂载对照图');
        const snapshot = await editor.snapshot.capture();
        await viewer.snapshot.restore(snapshot);
        return viewer.snapshot.capture();
      },
      async edit(value) {
        const target = info.station;
        if (!target) throw new Error('当前站点不可读');
        const version = editor.sources.getVersion(target.sourceId);
        if (!(await editor.can('edit', { source: target.sourceId })))
          throw new Error('当前实例没有编辑权限');
        if (target.sourceId !== sourceId || !editor.sources.isCurrent(version))
          throw new Error('站点数据已更新');
        const mutation = editor.workspace.services.require('mutation');
        return mutation.apply({
          base: [mutation.snapshot(info.reference)],
          changes: [
            {
              type: 'attribute.update',
              target,
              set: { passengers: value },
            },
          ],
        });
      },
      properties: () => editor.getProperties(info.station),
      async undo() {
        try {
          return await editor.undoAsync();
        } finally {
          if (!closed) refresh();
        }
      },
      async verifyReadOnly() {
        if (!viewer) throw new Error('对照图尚未挂载');
        return (
          !(await viewer.can('edit', { source: sourceId })) &&
          !viewer.workspace.services.has('mutation') &&
          !(await viewer.can('writeback', { source: sourceId }))
        );
      },
      async preview(operation, input, signal) {
        const service = editor.workspace.services.get('operations');
        if (!service?.get(operation)) throw new Error('当前工作区未安装此分析工具');
        const version = editor.sources.getVersion(sourceId);
        const request = { id: operation, input, output: { mode: 'return' } };
        const available = await service.check(request, { signal });
        if (!available.available) throw new Error(available.error.message);
        const result = await service.execute(request, { signal });
        if (!editor.sources.isCurrent(version)) throw new Error('数据已更新，请重新执行分析');
        return result;
      },
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
