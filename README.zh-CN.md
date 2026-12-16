# emap

<p align="center">
  <img src="packages/examples/public/emap.svg" alt="Emap 标志" width="144" />
</p>

[English](README.md)

`@mapseekai/emap` 是纯浏览器端的 TypeScript 拓扑矢量地图引擎，负责渲染、查询、分析与交互编辑。数据以 mapshaper 拓扑结构存储，支持 Canvas2D、WebGL2（默认）与 WebGPU 渲染，数据处理与交互全部在浏览器本地执行。

## 核心能力

- **矢量格式：** 内置 GeoJSON、TopoJSON、Shapefile ZIP、KML 与 MSX 快照；通过 `@mapseekai/emap/arrow` 支持 GeoArrow 与 GeoParquet；通过 `@mapseekai/emap/geopackage` 导入多图层共享拓扑 GeoPackage。
- **图层与渲染：** 支持 `fill`、`line`、`circle` 图层及三套渲染后端，具备视域裁剪、随简化级别切换的显示弧段与属性驱动分桶填色。详见 [渲染器后端与 GPU 管线](docs/renderer-backends.md)。
- **符号与注记：** 属性表达式、分级设色、虚线与箭头线、点标记、MapLibre PBF 字形注记与图片符号。详见 [符号、注记与图标](docs/symbols-and-labels.md)。
- **本地栅格：** 通过 `@mapseekai/emap/geotiff` 在 Worker 中按窗口读取 GeoTIFF/BigTIFF、金字塔与波段并渐进显示（原生 GPU 数值纹理路径见 [原生 GPU 栅格渲染](docs/raster-gpu.md)）。
- **编辑与历史：** 支持选择、绘制、平移、旋转、缩放、拆分、合并、整形、多边形自动闭合及顶点/环/洞/多部件编辑；内置撤销、重做、事务、校验与选择恢复。
- **数据集操作：** `map.ops` 提供裁剪、擦除、融合、缓冲区、过滤、简化、分级、关联、投影、修复与环/部件操作（完整清单见 API 参考中的 `MapshaperOps`）。支持 Web Worker 卸载与过期结果校验，详见 [Worker 运行时与资源预算](docs/worker-runtime.md)。
- **SQL 与空间分析：** 通过 `@mapseekai/emap/duckdb` 运行类型化 DuckDB-Wasm SQL 与空间分析。
- **底图服务：** 可选 MapLibre 集成（`@mapseekai/emap/maplibre`）管理在线栅格/矢量底图与叠加服务，可编辑图层始终由 emap 管理。

| 业务场景 | 组合能力 |
| --- | --- |
| 本地数据查看器 | 多格式导入、多数据源图层、自动适配范围、属性查看与格式导出 |
| 交互地图编辑器 | 选择、吸附、绘制、顶点/环编辑、校验、撤销重做与事务 |
| 专题地图 | 属性分级、表达式样式、在线 SDF 注记、图片符号与可见性过滤 |
| 浏览器 GIS 分析 | 类型化 `map.ops`、投影转换、属性关联与 DuckDB 空间工具箱 |
| 矢量栅格工作区 | 可编辑矢量图层、GeoTIFF 窗口/波段与 MapLibre 底图 |
| 可扩展业务应用 | Cordis 服务/插件、预设、控件、事件与类型化 AI 能力注册 |

## 安装

```bash
pnpm add @mapseekai/emap
```

`maplibre-gl` 为公开类型所需的必需 peer，npm 和 pnpm 通常会自动安装；启用在线底图需注册 `mapLibrePlugin`。

导入核心模块与样式表：

```ts
import { Emap, TopologySource } from '@mapseekai/emap';
import '@mapseekai/emap/style.css';
```

TypeScript 需启用打包器解析模式：

```json
{
  "compilerOptions": {
    "module": "ESNext",
    "moduleResolution": "Bundler"
  }
}
```

## 快速开始

地图容器必须具有明确尺寸：

```html
<div id="map" style="width: 100%; height: 480px"></div>
```

```ts
import { Emap, TopologySource } from '@mapseekai/emap';
import '@mapseekai/emap/style.css';

const map = await Emap.create({
  container: 'map',
  renderer: 'webgl2', // 默认；也支持 'canvas2d' 和 'webgpu'
  expressionPolicy: 'disabled',
});

const source = await TopologySource.fromUrl('districts', '/data/districts.geojson');
await map.addSource('districts', source);

map.addLayer({
  id: 'district-fill',
  type: 'fill',
  source: 'districts',
  paint: {
    'fill-color': '#60a5fa',
    'fill-opacity': 0.45,
  },
});

map.addLayer({
  id: 'district-outline',
  type: 'line',
  source: 'districts',
  paint: {
    'line-color': '#1e3a8a',
    'line-width': 1.5,
  },
});

map.setExtent(source.getExtent());
```

宿主页面销毁时释放实例：

```ts
await map.dispose();
```

## 加载本地数据

先检查 `file.size`，再通过 `TopologySource.fromBytes()` 加载浏览器文件：

```ts
const file = input.files?.[0];
if (!file) throw new Error('请先选择文件');

const maxUploadBytes = 100 * 1024 * 1024;
if (file.size > maxUploadBytes) throw new Error('文件大小超过上传上限');

const source = await TopologySource.fromBytes('upload', await file.arrayBuffer(), {
  filename: file.name,
  resourceLimits: { maxInputBytes: maxUploadBytes },
  zipLimits: {
    maxCompressedBytes: maxUploadBytes,
    maxBytes: 500 * 1024 * 1024,
    maxEntries: 2_000,
    maxRatio: 100,
  },
});
```

`resourceLimits.maxInputBytes` 限制输入字节数，`zipLimits` 限制 ZIP 压缩大小与解压规模（默认各为 2 GiB）。压缩包内条目须有唯一 basename，重名会明确报错。

## 编辑与历史

交互 Handler 管理手势状态，`EditCommand` 负责可逆修改：

```ts
map.vertexEdit.enable();

if (map.canUndo()) map.undo();
if (map.canRedo()) map.redo();
```

需要原子提交或回滚的多步操作使用事务：

```ts
import type { Emap } from '@mapseekai/emap';

export async function cleanAndSimplify(map: Emap, source: string, target: string) {
  const transaction = map.beginTransaction();
  try {
    const cleaned = await map.ops.cleanLayer({ source, target });
    if (!cleaned.ok) {
      transaction.rollback();
      return cleaned;
    }
    const simplified = await map.ops.simplifyLayer({ source, target, percentage: 20 });
    if (!simplified.ok) {
      transaction.rollback();
      return simplified;
    }
    return await transaction.commit('Clean and simplify');
  } catch (error) {
    if (transaction.isOpen) transaction.rollback();
    throw error;
  }
}
```

- 操作返回 `OpResult`，通过 `ok` 处理业务失败，用 `try/catch` 捕获运行时异常。
- `source` 为已注册的数据源 ID，`target` 为其中的数据图层名或 ID。
- 通过 `map.getSource(sourceId)?.getLayers()[i]?.id` 读取原生图层 UUID。点选返回的 `FeatureRef.layer` 使用该 UUID。显示名称请读 `name`。可用 `map.layers.resolve(sourceId, { name })` 显式按唯一名称查找，名称呈 UUID 格式时也适用。改名、重排和工程快照往返都保留 UUID。
- 执行撤销/重做、清空历史或替换外部数据前，必须先提交或回滚未关闭的事务。外部替换数据集会重置该源的历史、选择与高亮状态。
- 默认 `expressionPolicy: 'disabled'` 禁用 JavaScript 表达式求值；仅在应用完全掌控且审阅过表达式时启用 `'trusted'`。

## 属性驱动填色

先计算分级并写入要素属性，再由填色图层读取烘焙结果：

```ts
await map.ops.classifyFeatures({
  source: 'districts',
  target: 'districts',
  field: 'population',
  method: 'quantile',
  classes: 4,
  colors: ['#eff3ff', '#bdd7e7', '#6baed6', '#2171b5'],
});

map.addLayer({
  id: 'population-fill',
  type: 'fill',
  source: 'districts',
  styleSource: 'mapshaper',
});
```

`fill-color` 同样支持样式指南中的安全表达式运算符，结果按数据集属性版本缓存。

## Worker 卸载

将 Worker 与 vendor 资源部署到页面可访问路径后开启 Worker 路由：

```ts
const map = await Emap.create({
  container: 'map',
  useWorker: 'auto',
  workerUrl: '/assets/emap-worker.js',
});
```

发布包中的 Worker 资源：

```text
@mapseekai/emap/dist/emap-worker.js
@mapseekai/emap/dist/mapshaper-vendor.js
@mapseekai/emap/dist/mapshaper-vendor.mjs
```

主线程在提交 Worker 结果前校验源身份、几何版本与属性版本。多实例共享运行时、池容量与 Tasklane 预算详见 [Worker 运行时与资源预算](docs/worker-runtime.md)。

## 可选集成

### Arrow 与 GeoParquet

```bash
pnpm add apache-arrow
pnpm add parquet-wasm # 仅 GeoParquet 需要
```

```ts
import { arrowFormatsPlugin, fromArrowTable, toArrowTable } from '@mapseekai/emap/arrow';

await map.ctx.use(arrowFormatsPlugin);
const optionalSource = new TopologySource('upload', { formats: map.formats });
```

`parquet-wasm` 在首次使用 GeoParquet 时按需加载。

### GeoPackage

`@mapseekai/emap/geopackage` 通过 NGA SQLite WASM 读取矢量表，经 GP Binary 或 WKB 转为 TypedArray。所有矢量表保留在同一 dataset 中并共享 `ArcCollection`，支持主线程与 Worker 执行：

```ts
import { geoPackagePlugin } from '@mapseekai/emap/geopackage';

await map.ctx.use(
  geoPackagePlugin({
    workerUrl: '/assets/emap-geopackage-worker.js',
    wasmUrl: '/assets/sql-wasm.wasm',
  }),
);
const source = new TopologySource('gpkg', { formats: map.formats });
await source.setData({ filename: file.name, content: new Uint8Array(await file.arrayBuffer()) });
await map.addSource('gpkg', source);
```

部署资源、CRS、多图层、Z/M 与内存限制见 [GeoPackage 指南](https://mapseekai.github.io/mapseekai/emap/data/geopackage)。

### 本地 GeoTIFF 栅格

[`/geotiff` 集成](https://mapseekai.github.io/mapseekai/emap/data/geotiff) 在 Worker 中从文件引用按窗口读取北向上（north-up）本地 GeoTIFF/BigTIFF。超过 2 GiB 的文件须具备有效的内部或外部金字塔。

组合注册 `rasterPlugin()` 与 `geoTIFFPlugin()` 并部署 `emap-geotiff-worker.js`。高位深数据自动拉伸为 8 位显示字节并保留原始数值；导航期间就绪瓦片逐块替换裁剪后的旧分辨率缓存。RGB 与单波段控制见 `geotiff-viewer` 示例。

### DuckDB-Wasm

```bash
pnpm add @duckdb/duckdb-wasm apache-arrow
```

```ts
import { createDuckDbRuntimeFromJsDelivr, attributeFilter } from '@mapseekai/emap/duckdb';

const runtime = await createDuckDbRuntimeFromJsDelivr();
const result = await attributeFilter(
  source.getDataset()!,
  { sql: 'SELECT geometry, name FROM input WHERE active = true' },
  runtime,
);
```

`attributeFilter` 接受单条经校验的 `SELECT` 语句。DuckDB 工具箱覆盖 Overlay、Proximity、Aggregate、Join、Geometry、Transform、Selection 与 Data Management。距离类操作须使用投影坐标系，经纬度输入会被 CRS 校验拒绝。

### MapLibre 服务

```ts
import { mapLibrePlugin } from '@mapseekai/emap/maplibre';

const map = await Emap.create({
  container: 'map',
  plugins: [mapLibrePlugin],
  mapLibre: {
    services: [
      { id: 'basemap', name: '底图', role: 'basemap', style: '/styles/basemap.json' },
    ],
    defaultBasemap: 'basemap',
  },
});
```

该集成负责 MapLibre source/layer 注册、请求版本取消、失败回滚与视图同步。

## 文档

### 仓库内技术指南

- [渲染器后端与 GPU 管线](docs/renderer-backends.md)
- [符号、注记与图标](docs/symbols-and-labels.md)
- [Worker 运行时与资源预算](docs/worker-runtime.md)
- [原生 GPU 栅格渲染](docs/raster-gpu.md)
- [发布清单](docs/release-checklist.md)
- [可运行示例](packages/examples/examples)

### 文档站（`emap-web`）

- [安装](https://mapseekai.github.io/mapseekai/emap/getting-started/installation)
- [快速开始](https://mapseekai.github.io/mapseekai/emap/getting-started/quick-start)
- [核心概念](https://mapseekai.github.io/mapseekai/emap/concepts/emap)
- [技术架构与源码组织](https://mapseekai.github.io/mapseekai/emap/concepts/architecture)
- [编辑指南](https://mapseekai.github.io/mapseekai/emap/guides/editing)
- [样式指南](https://mapseekai.github.io/mapseekai/emap/guides/styling)
- [Worker 指南](https://mapseekai.github.io/mapseekai/emap/guides/worker)
- [DuckDB 指南](https://mapseekai.github.io/mapseekai/emap/data/duckdb)
- [兼容性](https://mapseekai.github.io/mapseekai/emap/reference/compatibility)
- [llms.txt](https://mapseekai.github.io/mapseekai/emap/llms.txt)

## 架构

`Emap` 是根公共入口类，`src/` 划分为六个职责区：

```text
src/
├── domain/          # GIS Source / Geometry / Edit / Validation 领域层
├── engine/          # 地图执行、交互、渲染、Worker 与内置 Provider
├── runtime/         # 原生 Cordis Context / Service / Plugin / Preset / AI Capability
├── integrations/    # Mapshaper / MapLibre / Arrow / DuckDB / GeoPackage / GeoTIFF / luma / 字形 PBF
├── ui/              # 控件、图标、CSS 与主题
├── shared/          # Ambient 声明与跨层类型边界
└── index.ts         # 显式根公共 API
```

运行时直接使用上游 `cordis@4.0.0-rc.15`。`map.ctx` 是原生 `Context`，服务通过声明合并与 `ctx.provide()` 注册，Feature 和 Provider 使用原生 `inject`、`apply` 和 `effect`，资源生命周期由 `Fiber` 管理。插件定义使用上游的 `Component` 类型。

先保留 `ctx.use()` 返回的 Fiber，再等待它。等待 Fiber 会等组件就绪，并返回组件的类实例（如果有）。重载组件时，调用 `fiber.restart()`，然后再次 `await fiber`。如果还需要等待依赖该组件的其他组件，使用 `await settleContext(map.ctx)`。

主执行路径：

```text
DOM 指针输入
  → engine/core Handler
  → 已校验编辑计划或 engine/map Operation
  → domain EditCommand / operation runner
  → Source 版本、历史、事务与选择状态
  → 渲染失效
  → RenderScheduler
  → layer renderer → CanvasPainter / LumaPainter
```

职责分工：

- `src/domain/source/`：数据源契约、图层创建规则和 DisplayArcs 生命周期。
- `src/domain/edit/commands/`：编辑规划和可逆补丁。`src/domain/geo/`：坐标、投影和测量数学。
- `src/engine/map/`：将 Mapshaper 操作绑定到具体的 `TopologySource`、投影和原生编辑命令。
- `src/engine/map/ops/`：Mapshaper 支持的数据操作编排；`src/engine/core/handlers/`：浏览器交互；`src/engine/rendering/`：渲染调度和 Painter 契约。
- `src/runtime/`：只负责 Cordis 组合，包括 Service 契约、Provider、Feature Plugin、Preset 和 AI Capability 注册。
- `src/integrations/mapshaper/adapter.ts`：访问 `mapshaper.internal.*` 的正常边界；MapLibre、Arrow、DuckDB 都有独立 integration 边界。
- `/context`、`/services`、`/providers`、`/plugins`、`/presets`、`/ai`、`/maplibre`、`/arrow`、`/duckdb`、`/geopackage` 按能力组织为稳定的 package subpath。

- `src/domain/source/`：数据源契约、图层规则与 DisplayArcs 生命周期。
- `src/domain/edit/commands/` 与 `src/domain/geo/`：编辑规划、可逆补丁及坐标/投影/测量数学。
- `src/engine/map/` 与 `src/engine/map/ops/`：将 mapshaper 操作绑定到 `TopologySource`、投影与编辑命令。
- `src/engine/core/handlers/` 与 `src/engine/rendering/`：浏览器交互、渲染调度与 Painter 契约。
- `src/runtime/`：仅负责 Cordis 组合（Service 契约、Provider、Plugin、Preset、AI Capability）。
- `src/integrations/mapshaper/adapter.ts`：访问 `mapshaper.internal.*` 的唯一常规边界，外部生态隔离在 `src/integrations/`。
- `/context`、`/services`、`/providers`、`/plugins`、`/presets`、`/ai`、`/maplibre`、`/arrow`、`/duckdb`、`/geopackage`、`/geotiff` 为独立子路径导出。

单元测试与源码同目录同名（`foo.ts` + `foo.test.ts`，每实现文件至多一个）。跨模块集成、浏览器、构建、类型契约、文档、示例与安全测试位于根目录 `test/`，由 `test-layout:check` 与 `typecheck:contracts` 强制校验。

## 开发

环境要求：Node.js 22.18–24，pnpm 11.15.1。

日常改动按 [验证规则](AGENTS.md#verification) 选择受影响的检查；发布准备须通过 [发布清单](docs/release-checklist.md) 中的完整门禁。

完整测试套件会读取 `dist/` 构建产物，先运行 `pnpm run build` 再运行 `pnpm run test:run`。纯源码测试可直接执行 `pnpm exec vitest run <path>`。

```bash
pnpm install --frozen-lockfile
pnpm run format:check
pnpm run lint
pnpm run typecheck
pnpm run typecheck:contracts
pnpm run typecheck:examples
pnpm run test-layout:check
pnpm run architecture:check
pnpm run capabilities:check
pnpm run build
pnpm run test:run
pnpm run test:duckdb
pnpm run bundle:smoke
pnpm run examples:verify
pnpm run audit:prod
pnpm pack --dry-run
```

- **Lint 与格式化：** `pnpm run lint` 使用 Oxlint 执行类型感知检查；Biome 负责代码与配置格式化（`pnpm run format:check`）。
- **TypeScript 工程：** `pnpm run typecheck` 检查浏览器源码，其余工程分别运行 `typecheck:tests`、`typecheck:examples`、`typecheck:tooling`。
- **示例站：** `pnpm run examples:dev` 与 `pnpm run examples:build`。
- **API 参考：** `pnpm run api:build` 将 TypeDoc 产物生成到被忽略的 `dist/api/`；文档站正文、翻译与发布在独立仓库 `emap-web` 维护。
- **DuckDB 集成测试：** `pnpm run test:duckdb` 启用 `DUCKDB_WASM_INTEGRATION=1` 运行 DuckDB 套件。
- **Mapshaper 操作修改：** 遵循 [代码约定](AGENTS.md#code-conventions)，并验证历史、选择、Worker 与过期操作行为。

## 安全

漏洞上报流程见 [SECURITY.md](SECURITY.md)。外部输入配置保持 `expressionPolicy: 'disabled'`，并按宿主资源设置上传大小预算。

## 许可证

[MPL-2.0](LICENSE)
