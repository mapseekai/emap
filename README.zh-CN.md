# Emap

[English](README.md)

Emap 是在浏览器中显示、查询和编辑地理数据的 TypeScript 引擎。例如，地块审核系统可以只打开一次数据，在左图移动一处共用边界，右图随即显示已提交的结果。两张图各自保存视角、图层顺序和选择集。

当前源码使用全新的公开接口。请用本次构建的包运行示例。接入过旧版的系统需要调整导入路径、数据引用、编辑和持久化代码，详见[接入说明](docs/integration.md)。

## 显示两个站点

宿主应用需要支持 ES 模块和 CSS。先在本仓库运行[开发命令](#开发)，再运行 `pnpm pack`。在宿主项目中把实际文件路径传给 `pnpm add /path/to/mapseekai-emap-<version>.tgz`。在浏览器里等页面的 body 创建完成后执行以下入口代码。

```ts
import { createViewer } from '@mapseekai/emap/presets/viewer';
import '@mapseekai/emap/style.css';

export async function showStations(container: HTMLElement) {
  const map = await createViewer({ container, renderer: 'webgl2' });
  try {
    await map.addSource('stations', {
      type: 'vector',
      data: {
        type: 'FeatureCollection',
        features: [
          { type: 'Feature', id: 1, properties: { name: 'West' },
            geometry: { type: 'Point', coordinates: [120.1, 30.2] } },
          { type: 'Feature', id: 2, properties: { name: 'East' },
            geometry: { type: 'Point', coordinates: [120.3, 30.4] } },
        ],
      },
    });
    map.addLayer({
      id: 'stops', source: 'stations', type: 'circle',
      paint: { 'circle-color': '#145abc', 'circle-radius': 6 },
    });
    map.fitBounds([120, 30.1, 120.4, 30.5]);
    return map;
  } catch (error) {
    await map.dispose();
    throw error;
  }
}

const container = document.createElement('div');
container.style.height = '420px';
document.body.append(container);
const map = await showStations(container);
export const unmount = () => map.dispose();
```

离开页面时调用 `await unmount()`。容器宽高必须大于零。默认渲染器为 Canvas2D，也可显式选择 `webgl2` 或 `webgpu`，并在设备不支持时处理初始化失败。详见[渲染器](docs/renderer-backends.md)、[符号和标注](docs/symbols-and-labels.md)及[栅格显示](docs/raster-gpu.md)。

## 两张地图共享一个工作区

把两个有尺寸的容器和一份包含多边形的 GeoJSON 文件传给 `inspectParcels`。使用 `editorPreset` 创建的工作区持有数据、写入服务和历史。右图可以单独浏览，借用工作区的浏览地图默认只读。

```ts
import { createWorkspace, createEditor, createViewer, editorPreset } from '@mapseekai/emap';

export async function inspectParcels(left: HTMLElement, right: HTMLElement, file: File) {
  const workspace = await createWorkspace({ preset: editorPreset });
  const views: { dispose(): Promise<void> }[] = [];
  const close = async () => {
    try {
      await Promise.all(views.map(view => view.dispose()));
    } finally {
      await workspace.dispose();
    }
  };
  try {
    await workspace.addSource('lots', { type: 'vector', format: 'geojson', data: file });
    const source = workspace.getSource('lots')!;
    const layer = source.getLayers().find(item => item.geometry_type === 'polygon');
    const bounds = source.getBounds();
    if (!layer || !bounds) throw new Error('Expected parcel polygons');

    const editor = await createEditor({ container: left, workspace });
    views.push(editor);
    const overview = await createViewer({ container: right, workspace, readOnly: true });
    views.push(overview);
    for (const map of [editor, overview]) {
      map.addLayer({ id: 'lots-fill', source: 'lots', 'source-layer': layer.id, type: 'fill',
        paint: { 'fill-color': '#197065', 'fill-opacity': 0.75 } });
      map.fitBounds(bounds);
    }
    editor.tools.activate('vertex');
    return { editor, overview, workspace, close };
  } catch (error) {
    await close();
    throw error;
  }
}
```

页面卸载时调用返回的 `close()`。有地图仍在使用工作区时，关闭工作区会失败。应先关闭借用数据的地图，再关闭工作区。单图应用调用 `createEditor({ container })` 时，地图会自行创建和释放私有工作区。

## 提交编辑

从矢量拾取结果或要素目录取得 `FeatureRef`。它包含 `sourceId`、`dataLayerId` 和 `featureId`。显示图层 ID 只在本地图内有效，行号会在排序后变化。

以下示例把两条记录的字符串字段 `review` 一起改为已通过。只有宿主确认后才会发布。任何一次编辑失败或确认回调拒绝，其他视图读到的仍是原值。

```ts
import type { FeatureRef, Workspace } from '@mapseekai/emap';

export async function approvePair(
  workspace: Workspace,
  left: FeatureRef,
  right: FeatureRef,
  confirm: () => Promise<void>,
) {
  return workspace.mutation.transaction(async tx => {
    await tx.stage({ type: 'attribute.update', target: left, set: { review: 'approved' } });
    await tx.stage({ type: 'attribute.update', target: right, set: { review: 'approved' } });
    await confirm();
  });
}
```

事务返回 `CommitOutcome`。先检查 `changed`，再读取提交结果。安装历史插件后，调用一次 `await workspace.history.undoAsync()` 就能撤销两条记录的变更。事务存续期间会占用相关资源，确认回调应尽快返回。

## 无地图分析

无界面工作区可以导入、检查和导出数据。需要算子时使用分析预设。下面的函数接收 GeoJSON 字节，导出简化后的新图层，输入数据保持原样。

```ts
import { createWorkspace } from '@mapseekai/emap/presets/headless';
import { analysisPreset } from '@mapseekai/emap/analysis';

export async function simplifyLines(data: Uint8Array) {
  const workspace = await createWorkspace({ preset: analysisPreset });
  try {
    await workspace.addSource('roads', { type: 'vector', format: 'geojson', data });
    const layer = workspace.getSource('roads')!.getLayers()[0];
    if (layer?.geometry_type !== 'polyline') throw new Error('Expected line data');
    const { layer: result } = await workspace.operations.run('geometry.simplify', {
      input: { type: 'layer', ref: { sourceId: 'roads', dataLayerId: layer.id } },
      options: { percentage: 50, keepShapes: true },
    });
    return await workspace.sources.exportSource(result.sourceId);
  } finally {
    await workspace.dispose();
  }
}
```

详见[算子工具](docs/operation-tools.md)和 [Worker 指南](docs/worker-runtime.md)中的宿主授权、取消与调度说明。按实际启用的适配器安装可选的同伴依赖。

## 架构

| 作用域 | 职责和生命周期 |
| --- | --- |
| Runtime | 工作区可共享的 Cordis 插件环境。自定义宿主从 `@mapseekai/emap/runtime` 开始。 |
| Workspace | 数据源、原生图层、拓扑、版本，以及可选的写入、历史、计算和存储服务。 |
| Map | 绑定当前调用方的工作区视图、渲染器、相机、显示图层、控件和交互工具。 |

跨系统共享类型和 TypeScript 模块扩展统一从 `@mapseekai/emap/contracts` 导入。可按需使用 `@mapseekai/emap/presets/` 下的 headless、viewer 或 editor 入口来控制首次加载的依赖。包根入口也提供三个工厂。可选模块、快照、资源归属和失败处理见[接入说明](docs/integration.md)。

[架构决策记录](docs/migration.md#architecture-decision-record)说明了共享编辑的提交边界、资源归属和首次写入的开销。

## 开发

使用 `package.json` 指定的 Node.js 范围（最低 22.18）和锁定的 pnpm 版本。

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run examples:dev
```

运行 `pnpm run release:verify:local` 执行不依赖浏览器的检查。[发布清单](docs/release-checklist.md)还包含真实浏览器矩阵、发布包内容、CI 和版本要求。代码分为六个职责区，调整依赖前请阅读[项目约定](https://github.com/mapseekai/emap/blob/master/AGENTS.md)。

## 安全

在工作区入口配置访问权限和导入预算。仅加载受信任的插件。存储或提供数据的服务端仍需自行执行权限校验。请按 [SECURITY.md](SECURITY.md) 私下报告安全问题。

## 许可证

[MPL-2.0](LICENSE)
