# Worker 运行时与资源预算

`emap` 管理的全部 Web Worker 均基于 `@mapseekai/tasklane@0.2.0-beta.2`（Wire 协议 v7）调度。DuckDB-Wasm 保留其官方 Worker、协议与生命周期，不由 Tasklane 托管。

| 工作负载 | 所有权与取消语义 |
| --- | --- |
| Mapshaper 数据操作 | 运行时作用域，支持有界异步打包、硬取消与独立 Worker 槽位调度 |
| GPU 几何准备 | 独占 Session，持有有界精确三角化缓存、transferable 批次、硬取消与重试新代际 |
| MSDF 文字生成 | 独占 Session，持有字体引擎与 WASM 堆，支持协作取消与显式引擎销毁 |
| GeoTIFF 解码 | 每个解码副本一个 Session；主读取器常驻，可选副本按需回收，物理释放后才归还槽位 |
| GeoPackage 导入 | 独占导入 Session，采用拉取式（pull-based）按块租约读取，末尾单独发送结束哨兵 |
| 示例 Benchmark Worker | 模块 Worker Session，持有示例导入的渲染数据集与 LOD 源 |

## 运行时所有权与部署

地图默认按需创建懒加载运行时，并在 Cordis 生命周期结束时释放（同时等待几何、注记与栅格 Provider 的物理清理屏障，清理失败的 owner 保留以便后续 `dispose()` 重试）。Mapshaper、几何、字体与未自定义 URL 的 GeoTIFF Provider 共用该运行时；独立使用的导入/源/字体/几何客户端各自维护独立的兜底运行时。

多实例共享同一运行时时，由应用显式创建并在全部消费者销毁后释放：

```ts
import { createEmapWorkerRuntime, Emap } from '@mapseekai/emap';
import { geoTIFFPlugin } from '@mapseekai/emap/geotiff';
import { geoPackagePlugin } from '@mapseekai/emap/geopackage';

const workers = createEmapWorkerRuntime({
  urls: {
    mapshaper: '/assets/emap-worker.js',
    geometry: '/assets/emap-geometry-worker.js',
    msdf: '/assets/emap-msdf-worker.js',
    geotiff: '/assets/emap-geotiff-worker.js',
    geopackage: '/assets/emap-geopackage-worker.js',
  },
  sizes: { mapshaper: 2 },
});

const map = await Emap.create({
  container: 'map',
  workerRuntime: workers,
  useWorker: 'auto',
  plugins: [
    geoTIFFPlugin(),
    geoPackagePlugin({
      workerUrl: '/assets/emap-geopackage-worker.js',
      workerRuntime: workers,
    }),
  ],
});

await map.dispose();
await workers.dispose();
```

- **借用隔离**：地图与客户端绝不销毁外部注入的 `workerRuntime`；运行时中配置的 pool URL 优先于单客户端 URL。`openGeoTIFF` 与 `importGeoPackageInWorker` 均支持传入 `workerRuntime`。
- **同构构建部署**：主包与全部 Worker 资源必须来自同一构建（协议 v7）。Mapshaper 与 GeoPackage Worker 依赖同级 `mapshaper-vendor` 文件，GeoPackage 依赖 `sql-wasm.wasm`，MSDF 依赖同级 `msdf/` 目录。

## 池容量与内存准入预算

以下数值均为 Tasklane 准入预留上限（用于背压控制，不代表预分配，也不等同于浏览器进程 RSS）。

| 维度 | 默认配置 |
| --- | --- |
| 共享运行时全局上限 | 最多 **19** 个物理 Worker、**4** 个并发活跃任务、**1** 个异步准备、**64** 个排队任务 |
| 各池并发槽位 | Mapshaper `1`、Geometry `4`、MSDF `4`、GeoTIFF `8`、GeoPackage `2` |
| 批量任务信封 | 导入任务上限 **2 GiB**；共享运行时在 2 GiB 基础上额外预留 **192 MiB** 输入与 **768 MiB** 输出余量，允许 3 个交互任务与 1 个满载批量任务并行；暂存预留 **4 GiB** |
| Worker 缓存预留 | Geometry **64 MiB**；MSDF **256 MiB / Worker**；GeoTIFF **256 MiB / Worker**；GeoPackage **2 GiB** |
| 栅格解码常驻租约 | 每套 emap 运行时共享 **256 MiB**（可通过 `limits.budgets.residentBytes` 覆盖）；独立运行时互不占用配额 |
| Mapshaper 超时 | `MapshaperWorkerPool.jobTimeoutMs` 须为 `1`–`2147483647` 整数，拒绝旧版 `0`（无界执行） |

- 协作取消会立即拒绝调用方，但物理槽位与暂存额度直到 `handle.settled` 后才归还。
- Mapshaper 与导入数据集通过二进制信封传输，保留 `Date`（含 Invalid Date）、TypedArray 元素类型与精确视图字节、以及 `__proto__` 等属性键，明确拒绝循环引用、getter 访问器与不支持对象。大缓冲走独立 transferable 附件，避免 MessagePack 复制；GeoPackage 通过 `createSizedResultSource` / `iterateSizedResults` 逐块声明输出大小并维持单块背压。

## GeoTIFF 缓存感知调度与自适应容量

GeoTIFF 默认使用 `workerScheduling: 'spatial'`。需要多副本亲和调度时可显式开启 `cache-aware` 与自适应池控制：

```ts
const workers = createEmapWorkerRuntime({
  adaptive: { geotiff: { sampleMs: 1000, idleMs: 30_000 } },
});

const source = await openGeoTIFF(file, {
  workerRuntime: workers,
  workerScheduling: 'cache-aware',
});
```

- **主读取器与可回收副本**：主读取器通过 `scope.acquireSession` 获取必选槽位，副本标记为可回收。全部槽位被必选主读取器占满时立即返回 `RASTER_WORKER_CAPACITY`；存在可回收副本或空闲普通 Worker 时，准入等待上限为队列超时与 5 秒取消上限的较小值。被回收的副本立即退出空间路由，容量恢复后可重建。
- **缓存感知路由**：分块层级通过 Tasklane `SessionGroup` 调度，每个读取器最多上报 128 个最近常驻块键。命中温缓存的请求路由至对应常驻副本，避免空闲冷副本重复解码；冷请求受就绪副本数限制，溢出保留在源队列以复用新就绪副本。条带层级仍使用扩大的主缓存。单源共享 16 请求与 64 MiB 解码并发上限。
- **自适应池与收缩下限**：默认关闭自适应控制以保留突发吞吐。启用后，未显式配置下限时默认保留至少 2 个初始槽位（不超过池上限）与每 Worker 256 MiB 缓存预留。读取器目录、压缩页与基础状态保留 **128 MiB** 保守底线，低于该底线的缩减回调会报告维护失败但保持主读取器可用。内存压力缓解后，后续读取按当前池容量恢复解码缓存上限（不主动预取）。

## 验证入口

```bash
pnpm exec vitest run \
  test/integration/worker/tasklane-regressions.test.ts \
  test/integration/worker/tasklane-lifecycle.test.ts
pnpm exec playwright test \
  test/browser/tasklane-migration.spec.mjs \
  test/browser/raster-scheduling.spec.mjs
```

对本地 TIFF 运行三轮冷/温调度对照时，可通过环境变量 `EMAP_SCHEDULING_FILE` 指定输入文件、`EMAP_SCHEDULING_OUT` 指定输出 JSON 路径，原文件只读不写。
