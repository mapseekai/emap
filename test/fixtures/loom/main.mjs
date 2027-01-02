import { createEditor, editorPreset } from '@mapseekai/emap/presets/editor';
import { openSession } from './session.mjs';

export async function start(options = {}) {
  const status = document.querySelector('#status');
  const tools = document.querySelector('#tools');
  const session = await openSession({
    createEditor,
    preset: editorPreset,
    ...options,
    left: document.querySelector('#left'),
    right: document.querySelector('#right'),
  });
  let unlink;
  let inRange;
  let previousSource;
  const controls = [];
  const layer = document.createElement('select');
  layer.setAttribute('aria-label', '当前图层');
  function show() {
    if (tools.childElementCount === 0) return;
    const info = session.current();
    if (previousSource !== info.sourceId) inRange = undefined;
    previousSource = info.sourceId;
    if (
      layer.length !== info.layers.length ||
      info.layers.some((id, index) => layer.options[index].value !== id)
    ) {
      layer.replaceChildren(
        ...info.layers.map((id) => {
          const option = document.createElement('option');
          option.textContent = id;
          option.value = id;
          return option;
        }),
      );
    }
    layer.value = info.sourceId ?? '';
    layer.disabled = !info.sourceId;
    for (const update of controls) update(info);
    if (!info.sourceId) {
      status.textContent = '当前站点图层不可读';
      return;
    }
    status.textContent = [
      `图层 ${info.sourceId}`,
      `坐标系 ${info.crs.coordinateSystem ?? info.crs.type}`,
      `字段 ${info.fields.join('、')}`,
      info.passengers === undefined ? '' : `客流 ${info.passengers}`,
      info.access,
      info.canUndo ? '可撤销' : '不可撤销',
      info.undo ? `最近修改 ${info.undo.sourceIds.join('、')}（${info.undo.changed.join('、')}）` : '',
      info.viewerReadOnly ? '对照图只读' : '对照图已卸载',
      inRange === undefined ? '' : `范围内 ${inRange} 个站点`,
    ]
      .filter(Boolean)
      .join(' · ');
  }
  function action(label, run, enabled = () => true) {
    const button = document.createElement('button');
    button.textContent = label;
    let busy = false;
    controls.push((info) => {
      button.disabled = busy || !enabled(info);
    });
    button.onclick = async () => {
      busy = true;
      button.disabled = true;
      let failure;
      try {
        await run();
      } catch (error) {
        failure = error;
      } finally {
        busy = false;
        show();
        if (failure && tools.contains(button) && session.reference)
          status.textContent = failure.message;
      }
    };
    tools.appendChild(button);
  }
  layer.onchange = () => {
    try {
      session.selectSource(layer.value);
    } catch (error) {
      layer.value = session.current().sourceId ?? '';
      status.textContent = error.message;
    }
  };
  tools.appendChild(layer);
  action(
    '同步视图',
    () => {
      unlink?.();
      unlink = session.link();
    },
    () => !!session.viewer,
  );
  action('解除同步', () => unlink?.());
  action(
    '修改客流',
    () => session.edit(session.properties().passengers + 1),
    (info) => info.editable && Number.isFinite(info.passengers),
  );
  action(
    '撤销',
    () => session.undo(),
    (info) => info.editable && info.canUndo,
  );
  action(
    '卸载对照图',
    () => session.unmountViewer(),
    () => !!session.viewer,
  );
  action(
    '重挂对照图',
    () => session.mountViewer(),
    () => !session.viewer,
  );
  action('复位', () => session.editor.resetView());
  action(
    '加载分析',
    async () => {
      const { sourceId, version } = session.current();
      const hits = await session.enableAnalysis();
      if (sourceId === session.current().sourceId && session.editor.sources.isCurrent(version))
        inRange = hits.length;
    },
    (info) => !!info.sourceId,
  );
  action('关闭工作区', async () => {
    await session.dispose();
    tools.replaceChildren();
    status.textContent = '工作区已关闭';
  });
  session.subscribe(show);
  show();
  return session;
}

if (document.documentElement.dataset.host !== 'loom') {
  start().then(
    (session) => {
      globalThis.loomFixture = session;
    },
    (error) => {
      document.querySelector('#status').textContent = error.message;
    },
  );
}
