import { useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { MetadataLayout, MetadataRow } from './components/LayerMetadataFields';
import { ToolboxTaskDock } from './components/ToolboxTaskDock';
import { toolboxRuns } from './components/toolbox-runs';
import { WorkspaceProvider } from './project/workspace/workspace-context';
import { createWorkspaceStore } from './project/workspace/project-workspace';
import type { MapInstance } from '@mapseekai/emap/presets/viewer';
import type { SourceLayerRef } from '@mapseekai/emap/contracts';

/** Installed into the isolated Loom checkout by build.mjs. The original components stay intact. */
export function mountPanel(
  element: HTMLElement,
  map: MapInstance,
  session: {
    subscribe: (notify: () => void) => () => void;
    current: () => {
      reference?: SourceLayerRef;
      access: string;
      canUndo: boolean;
      undo?: { sourceIds: readonly string[]; changed: readonly string[] };
      fields: string[];
    };
  },
) {
  const store = createWorkspaceStore();
  const jobs = toolboxRuns(store);
  const root = createRoot(element);
  const Icon = () => <span aria-hidden="true">·</span>;
  const openRuns = () => {
    jobs.requestFocus({ kind: 'tasks' });
  };

  function Panel() {
    const status = useSyncExternalStore(jobs.subscribe, jobs.getSnapshot, jobs.getSnapshot);
    const { reference, access, canUndo, fields, undo } = useSyncExternalStore(
      session.subscribe,
      session.current,
    );
    if (!reference) return <p>未找到可读的数据源</p>;
    const { sourceId } = reference;
    const read = map.sources.getVersion(sourceId);
    const isCurrent = () =>
      sourceId === session.current().reference?.sourceId && map.sources.isCurrent(read);
    return (
      <WorkspaceProvider store={store}>
        <MetadataLayout
          data-testid="loom-archive"
          header={
            <strong>
              {sourceId} · {access} · {canUndo ? '可撤销' : '不可撤销'}
              {undo && ` · 最近修改 ${undo.sourceIds.join('、')}（${undo.changed.join('、')}）`}
            </strong>
          }
          categories={[
            {
              id: 'source',
              label: '源信息',
              icon: Icon,
              badge: fields.length,
              content: (
                <dl>
                  <MetadataRow
                    label="坐标系"
                    value={String(map.getDisplayCRS().coordinateSystem)}
                  />
                  <MetadataRow label="属性字段" value={fields.join('、')} />
                  <MetadataRow label="数据修订" value={String(read.contentRevision)} />
                </dl>
              ),
            },
            {
              id: 'work',
              label: '工具箱',
              icon: Icon,
              badge: status.pendingCount,
              content: (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      jobs.enqueue({
                        op: 'buffer',
                        label: '站点缓冲区',
                        values: {},
                        execute: async (signal) => {
                          const operations = map.workspace.services.get('operations');
                          if (!operations?.get('geometry.buffer'))
                            return { status: 'error', error: '请安装缓冲区分析插件' };
                          if (!isCurrent()) return { status: 'error', error: '站点数据已更新' };
                          const projected = await operations.run(
                            'geometry.reproject',
                            {
                              input: { type: 'layer', ref: reference },
                              crs: 'EPSG:3857',
                            },
                            { signal },
                          );
                          if (!isCurrent()) return { status: 'error', error: '站点数据已更新' };
                          const query = {
                            id: 'geometry.buffer',
                            input: {
                              input: { type: 'layer', ref: projected.layer },
                              options: { distance: 50, units: 'meters' },
                            },
                          } as const;
                          const result = await operations.check(query, { signal });
                          if (!result.available)
                            return { status: 'error', error: result.error.message };
                          const { layer } = await operations.run(query.id, query.input, { signal });
                          const info = map.workspace.services.require('features').describe(layer);
                          if (info.geometryType !== 'polygon' || !info.count)
                            return { status: 'error', error: '无缓冲区结果' };
                          return isCurrent()
                            ? { status: 'completed' }
                            : { status: 'error', error: '站点数据已更新' };
                        },
                      });
                    }}
                  >
                    生成缓冲区
                  </button>
                  <output data-testid="operation-result">
                    {status.runs[0]?.error ?? status.runs[0]?.status}
                  </output>
                </>
              ),
            },
          ]}
        />
        <ToolboxTaskDock toolboxOpen={false} onOpenToolbox={openRuns} />
      </WorkspaceProvider>
    );
  }
  root.render(<Panel />);
  return () => {
    void jobs.cancelAll();
    root.unmount();
  };
}
