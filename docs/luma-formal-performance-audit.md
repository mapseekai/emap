# 正式地图与 luma-benchmark 的性能接线检查

日期：2026-09-23。基线提交为 `17fd94c2`，位于 `master` 分支。本次只做性能诊断，未修改正式渲染器、公开参数默认值或示例性能开关，也未提交或推送代码。

## 已接入能力与性能差异

在本次基线中，正式地图和实验页均已启用 WebGL2 和 WebGPU，性能差异主要来自上层管线。正式 `Emap` 通过 `LumaPainter` 调用 `GpuRenderer`，而实验页则经过 `BenchmarkRenderers` 的分块、Worker、屏幕缓存和手势快照流程再调用 `GpuRenderer`。三后端入口的统一并不代表这两条上层性能管线已经统一。

## 检查范围与测量口径

- 测试使用授权 Mac 上的本地代码以及完整的 `points.geojson`、`building.geojson` 和 `lucc.geojson`。
- 在 Chrome headless 环境下分别测量 WebGL2 和 WebGPU，地图视口为 960 × 640 CSS px，DPR=1。
- 当前授权机器对用户提供的 3000 端口示例访问返回 404，因此实测使用了正在运行的 `http://127.0.0.1:4187/mapseekai/emap/examples/luma-benchmark/`，未验证其他机器 3000 端口的构建。
- 测试先通过 benchmark 导入并准备数据，再把同一份已导入数据交给正式 `Emap.create()`。除正式注册时复制 dataset 元数据外，LUCC 和 building 的原始 arcs 与 shapes 引用保持不变，未再次解析文件。
- 测试固定了相同的颜色、线宽、点半径、填充透明度，以及逐项相等的 mx、my、bx、by 和画布尺寸。
- 两条管线各自保留原有的显示策略：benchmark 默认使用 3 px 点网格和屏幕描边过滤，正式地图默认使用 8 px 点网格和 DisplayArcs。因此这是一组相同输入、视图和基础样式下的管线对照，图形质量差异需另行做像素对照。
- 每个稳定视图采样 6 个真实重绘帧，报告主线程绘制与提交时间的中位数。统计排除了首次文件读取、解析和冷几何构建；GPU 执行时间与 FPS 需独立测量，样本比值仅对应本报告列出的示例。
- 测试另采集了同一段 20 次真实鼠标移动，分别统计手势过程中的 GPU 帧数和上传次数，结束帧单独统计。

## 参数和路径对照

| 项目 | 正式地图 | luma-benchmark |
| --- | --- | --- |
| 实际后端 | WebGL2 和 WebGPU，`getRenderer` 与真实设备匹配 | 相同 `GpuRenderer` |
| 圆点覆盖优化 | 默认启用 | 默认启用 |
| 线条 MSAA | auto（本机两后端均为 4 samples） | 相同默认值及适用条件 |
| 点 LOD | 默认启用，8 CSS px | 默认启用，3 CSS px |
| 路径范围裁剪 | 已有 `PathRangeIndex`，另有原有视口 arc 过滤 | 分块可见性及路径范围裁剪 |
| 描边显示过滤 | DisplayArcs 与原有微小 arc 过滤 | Worker 屏幕路径、半像素重复点过滤及按视图缓存 |
| 手势快照 | 上一完整帧 CPU 超过 1000/30 ms 时触发 | 默认开启，已有完整帧时直接进入预览 |
| 几何准备 | 正式 Painter 同步准备和筛选 | GeoJSON 专用 Worker 与异步分块准备 |
| 几何缓存 | 按 source、layer、绘制槽、版本和可见 ID 集合缓存 | 按稳定空间 chunk 缓存，视图变化复用 mesh |
| 256 MiB 预算 | 每帧结束执行硬淘汰 | 保护当前可见工作集，非可见数据用软预算，统计口径也不同 |

普通示例中的 `renderer` URL 参数只用来选择后端，不会自动开启 benchmark 专用的 `screenFilter` 或 `nav` 流程。`useWorker: true` 控制地图数据集操作的 Worker 路由，不会把 `LumaPainter` 的几何构建移入 Worker。

## 稳定帧实测

单位：ms，主线程绘制与提交中位数。

| 文件 | 视图 | WebGL2 benchmark | WebGL2 正式 | WebGPU benchmark | WebGPU 正式 |
| --- | --- | ---: | ---: | ---: | ---: |
| building.geojson | 完整范围 | 2.05 | 10.55 | 0.75 | 10.40 |
| building.geojson | 16× 近景 | 0.15 | 1.00 | 0.20 | 1.10 |
| lucc.geojson | 完整范围 | 3.40 | 11.05 | 1.45 | 11.05 |
| lucc.geojson | 16× 近景 | 0.25 | 8.45 | 0.55 | 8.90 |

在六组文件与后端测试中，所有稳定重复帧均未增加几何上传次数，也没有发生缓存预算淘汰。本次结果支持按缓存失效事件来分析上传行为；至于 256 MiB 缓存抖动的影响及缓存溢出的结构性风险，需使用超预算输入单独复现和验证。

由于双方均已启用点网格聚合，在同一完整范围下，正式默认绘制 2,338 个代表点，而 benchmark 绘制 20,679 个。在一次性诊断页面将正式图层的 `cellSize` 显式设为 3 后，正式地图也得到了 20,679 个代表点，但正式点帧的中位 CPU 时间在 WebGL2 下为 0.90 ms、在 WebGPU 下为 1.10 ms，而 benchmark 分别为 0.30 ms 和 0.20 ms。将网格设为 3 仅用于对齐点密度，线与面的性能差异需独立分析。

## 已定位的主要成本

### 1. 几何缓存命中之前仍重复准备弧段 ID

正式路径中的 `LumaPainter.drawArcs()` 每次调用都会先执行 `Int32Array.from(...).filter(...)`，然后才查询几何缓存；比较可见 ID 集合时也需要遍历内容。即使最终 mesh 命中缓存且未发生新上传，CPU 准备开销仍然存在。

在 WebGL2 下补充方法级计时后发现：LUCC 完整范围 6 帧的 `drawArcs` 累计耗时 66.4 ms，16× 近景累计 50.2 ms；building 完整范围累计 63.2 ms。同期由于 fill 缓存命中，`drawPolygonFill` 分别仅累计约 0.5 ms、0.1 ms 和 0.4 ms。这一方法级计时确认了开销集中在 `drawArcs`，但未进一步拆分其内部循环或驱动调用耗时。

### 2. 普通手势没有触发已有快照路径

原调度器将上一帧 CPU 时间大于 33.3 ms 作为进入快照的门槛。上文约 8–11 ms 的正式帧达不到这一阈值，即使真实 GPU 总工作量很大，渲染器仍会继续提交完整几何；GPU 执行耗时仍需单独测量。

在 16× 近景下执行同一段 20 次鼠标移动，两个 GPU 后端均得到以下结果。

| 数据 | benchmark 手势中 GPU 重绘 | 正式手势中 GPU 重绘 | benchmark 手势中几何上传 | 正式手势中几何上传 |
| --- | ---: | ---: | ---: | ---: |
| points | 0 | 20 | 0 | 20 |
| building | 0 | 20 | 0 | 40 |
| LUCC | 0 | 20 | 0 | 20 |

benchmark 在手势期间通过旧帧预览维持交互，待手势结束后再更新完整画面；而正式路径在可见 ID 集合变化后会重建对应的绘制槽，这不同于在稳定空间 chunk 上仅更新可见范围。表中统计的是对应的准备操作次数，原始数据复制量需另行统计。

我们在可销毁的测试地图中做了隔离触发条件实验：将调度器的上次耗时设为 34 ms 以激活原有快照分支后，building 和 LUCC 在手势中均降为 0 次 GPU 重绘和 0 次上传，仅在手势结束后重绘 1 次。该实验验证了快照触发策略的因果影响，生产默认值仍保持原设置。

### 3. 实验分块与正式可见要素路径的差异

对于 LUCC 16× 视图，benchmark 会选出 11 个可见 chunk，提交约 39,950 条过滤后的描边线段。正式路径则沿用可见要素与 DisplayArcs，只要某个超大面与视口相交，仍需提交该面的整个填充 mesh。稳定空间分块和按当前视图准备屏幕描边分别由各自机制控制。

### 4. 首次导入与几何准备的 Worker 责任不同

benchmark 通过 `importBenchmarkFile()` 和 `import-worker.ts` 导入 GeoJSON，并复用其几何准备 Worker。普通示例（例如 `mixed-data-viewer`）则先通过 `file.arrayBuffer()` 读取文件再调用 `source.setData()`，正式 Painter 的几何构建也在主线程执行。本报告仅测量稳定帧，两条完整文件导入流程的加载耗时需另行测量。

## 建议的迁移顺序

1. 优先统一 GPU 手势快照策略，并缓存弧段 ID 与可见选择准备结果，以消除暖帧中的重复遍历，同时保留样式、过滤与编辑版本失效机制、手势结束完整更新以及选择和编辑的正确性。
2. 将分块几何与 Worker 接入正式主路径，以稳定 chunk ID 作为 GPU 缓冲身份，避免每次可见 ID 变化都替换整段绘制槽。
3. 将屏幕描边缓存作为明确的显示优化接入正式渲染器，验证虚线、半透明、方向、图层顺序和缩放精度。统一配置应放在库和共享渲染层由各示例复用，并保持 examples 依赖 engine 而 engine 独立于示例。
4. 对缓存预算另做极端工作集测试，在既有显存预算和明确精度设置下评估速度。

## 代码依据

- `src/engine/providers/workspace/renderer-plugin.ts` 负责正式三后端选择。
- `src/integrations/luma/gpu-renderer.ts:127,209` 定义圆点与线条默认策略。
- `src/integrations/luma/painter.ts:147,213` 负责范围选择与每帧弧段 ID 准备。
- `src/integrations/luma/painter-cache.ts:57,102` 负责绘制槽、可见集合缓存键与预算淘汰。
- `src/engine/rendering/point-lod.ts:164` 定义正式点网格默认值为 8。
- `src/engine/rendering/render-scheduler.ts:4,83` 控制 33.3 ms 条件式快照。
- `packages/examples/src/luma-benchmark/main.ts:82,95` 默认开启实验快照与屏幕过滤。
- `packages/examples/src/luma-benchmark/renderers.ts` 负责分块准备、绘制和可见工作集保护。
- `packages/examples/src/luma-benchmark/import-file.ts:178` 提供专用 GeoJSON 与几何 Worker。
- `packages/examples/examples/mixed-data-viewer/index.html:119` 展示普通示例的文件导入方式。

原始 JSON、在一次性浏览器页面中添加的计时包装脚本以及日志保存在 `test-results/formal-luma-performance-audit/`（该目录被 git 忽略，未上传原始数据）。两轮诊断均无 pageerror，资源释放后 Worker 数为 0。本次未修改代码，也未重新运行整库回归，结论仅基于代码检查与本次专门实测。
