# 渲染器后端与 GPU 管线

`emap` 支持 `canvas2d`、`webgl2`（默认）和 `webgpu` 三种渲染后端。三者共享数据源、样式、选择、编辑与历史服务，渲染器在 `Emap.create()` 时确定，切换后端需要重新创建地图实例。

附属文字与图标详见 [符号、注记与图标](symbols-and-labels.md)，原生数值栅格 GPU 路径详见 [原生 GPU 栅格渲染](raster-gpu.md)，Worker 调度与内存配额详见 [Worker 运行时与资源预算](worker-runtime.md)。

## 创建与生命周期

```ts
const map = await Emap.create({
  container: 'map',
  renderer: 'webgl2', // 'canvas2d' | 'webgl2' | 'webgpu'
  glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
  defaultFontStack: ['Noto Sans Regular'],
  geometryWorkerUrl: '/assets/emap-geometry-worker.js',
  screenPathFiltering: true, // 大数据不透明实线屏幕过滤
});

map.getRenderer();
```

- **显式失败**：GPU 不可用或初始化失败时，`Emap.create()` 直接拒绝并释放已分配资源，不会静默降级。需要兼容路径时，宿主应显式传入 `renderer: 'canvas2d'`。
- **空/无头模式**：headless 或 empty 模式下不创建 GPU 设备，`getRenderer()` 返回 `null`。传入自定义 `painterFactory` 会覆盖默认 Provider。
- **调用链与取消**：初始化经由 Cordis preset、`provider.renderer`、`painterFactory` 进入异步 `CanvasRenderService.initialize`，创建主 Painter 与独立覆盖层 `CanvasPainter`。初始化期间 Provider 保持 LOADING 状态，依赖它的 Handler 在主 Painter 就绪后才激活。若根 Context 在完成前释放，未完成流程会取消，迟到返回的 Painter 立即销毁且不挂载到 DOM。

## 渲染架构与绘制一致性

GPU 主 Painter 复用 `GpuRenderer`：点与图标复用原始坐标缓冲，线路径使用 `pathGeometry` 与 `PathRangeIndex`，面填充使用保留孔洞信息的 `polygonGeometry`，文字使用单通道 R8 SDF 图集。主帧在 `finally` 中提交，普通高亮、编辑手柄、绘制预览与测量文字运行在独立 Canvas2D 覆盖层上，不触发底层数据层重绘。

三后端保持一致的绘制语义：

- **点样式**：半径为 `0` 时隐藏（Canvas2D 不再将其改回默认值），空心点描边宽 1 CSS px，半透明点逐点叠加。
- **分数 DPR 对齐**：按实际整数 backing 宽高计算设备比例，统一对齐图片四边与 scissor 区域，避免瓦片接缝出现半像素空隙。
- 原生标注与测量读数按 Unicode 码点请求同一在线 PBF 字库。服务缺字时跳过该条文字，已就绪的其他标注继续绘制。[符号、注记与图标](symbols-and-labels.md)
- **Canvas2D 兼容路径**：大矢量绘制分摊到多个动画帧，通过视口大小的暂存画布保持图层顺序后再统一替换可见画面；小任务同步完成。静态样式且混合状态稳定的局部删除可走区域重绘，其余场景及撤销/重做走完整重绘。
- **GPU 删除要素**：同一视口、样式未变时，已画完的地图会保留到删除结果可以完整显示，再一次换帧；撤销和重做相同。高亮单独清除，不复用删除前的要素编号。切换视口、修改样式、几何任务报错，或连续 500 毫秒没有网格构建进展时，恢复普通渐进出图。

拖动节点时，WebGL2 与 Canvas2D 只在旧边与新边扫过的像素带内重画静态实线和面，不重画两条边之间未改变的地块。底图与修改在同一张画布上按原图层、要素顺序合成，可保留半透明填充和共享边；非整数缩放也不会在区域边缘露出背景。松开后提交一次编辑，取消则恢复原图。提交时最多保留预览一秒，等原生画面就绪；期间改变样式、数据、显隐或视图，会立即交还画布，不会挡住新的场景。若扫过的要素或顶点过密、屏幕画布超过 8,388,608 个物理像素，或使用 WebGPU，编辑手柄仍跟随指针，几何交回原生绘制。忙帧结束后会补画最新位置，不必松开鼠标。标注、过滤器、样式表达式、自定义阶段和显示简化仍使用原生路径；GPU 场景若有不能确认为不透明的描边，也保留原生混色。

## 大矢量 GPU 准备与提交管线

小几何保持同步绘制；大矢量在正式 WebGL2 / WebGPU 后端下走分块与独立几何 Worker 管线（数据导入与首次业务索引建立不属几何 Worker 职责）：

1. **二进制几何与微批次**：Worker 使用平坦 XY + offsets 数组和稳定 Morton 基数排序构建空间分块（每批次上限 262,144 源顶点 / 8,192 成员），并输出带对齐统计的 `uint16` 分块索引。请求的首个任务立即执行，后续小任务合并为最多 8 个任务、总 transferable backing buffer 不超过 2 MiB 的微批次，单地图保持一个懒启动几何 Worker。原生弧长可安全估算时跳过额外坐标扫描。
2. **面与边界同步呈现**：面图层通过 `drawPolygon` 组合命令管理填充与可选边界（`line-width: 0` 禁用边界，`fill-opacity: 0` 仅描边）。冷加载采用有向依赖：面仅等待自身所需的描边弧段就绪后提交，避免未完成的半成品闪烁；共享边取并集且每帧仅绘制一次。每帧先按表达式桶顺序画完已选填充，再画描边，确保半透明叠加准确。独立 `line` 图层与无描边面不引入该等待。
3. **超大面三角形裁剪与精确复用**：Worker 按空间顺序组织完整三角形并建立保守 XY 包围盒，主线程通过 Flatbush 仅提交视口内可见的索引区间，不改写原始环。冷近景面缓冲按扩张视口（约 1/64 跨度 + 网格对齐余量）压紧上传；同精度完整缓冲已驻留时直接复用。Worker 内按 `(source, geometryIdentity, featureId)` 维护精确三角化缓存，成员变动时直接复用未变要素。
4. **描边存储与共享缓冲页**：二维不透明实线预计算仿射连接并过滤无效实例。屏幕过滤后的坐标以高低位（high/low）无损分流：低位全零采用 48 字节实例，存在非零低位采用 64 字节实例。适合的填充与描边在首次上传时直接写入共享 GPU 缓冲页，按物理页合并相邻且兼容的可见实例区间；非等比导航下禁用不兼容包络，避免跨越过滤空洞或已回收区间。
5. **有序绘制计划与 WebGPU 命令复用**：WebGL2 与 WebGPU 共用有序 mesh 与可见范围提交计划（`mesh-command-cache`）。WebGPU 对满足条件的面与不透明 4× MSAA 描边自动录制原生 `GPURenderBundle`，其余绘制走常规管线。失效范围按实际 mesh 依赖精确收敛，不连带清空无关图层。

## 导航、渐进渲染与缓存预算

### 渐进出图与原生导航

WebGL2 与 WebGPU 在平移缩放期间直接使用已驻留 GPU 缓冲按当前 `AffineTransform` 重绘，点、图标与文字保持 CSS 尺寸，不再因旧截图缩放而失真。导航过程按约 80 ms 合并视口规划与文字布局，Worker 持续补齐新区域，手势结束后校准最终视图。文字在手势中以地面锚点 + CSS 偏移预览，图集页回收通过代际检查防止旧 UV 误采样。Canvas2D 与未实现原生导航的自定义 Painter 继续使用自适应快照。

弧段准备拆分为“准备条件”和“实际几何”两级缓存：视口、几何版本与有序输入选择不变时跳过重复过滤；视口变化但选择集不变时继续复用原 mesh。大 GeoPackage 分块导航优先检查空间块，完整落入视口的线块直接复用成员，仅边缘块重新裁剪。

### 内存预算与诊断

几何缓存键由 `(source, layer, editVersion, inputIdentity, visibleMemberOrLod, arcRetention)` 组成，颜色、半径、图标尺寸与旋转等 paint 属性变更不触发几何重建。

| 资源项 | 预算与语义 |
| --- | --- |
| 小几何与分块软预算 | **256 MiB**，优先淘汰非可见数据；帧收集期间保护上一帧与当前 replay 所需分块，防止超预算淘汰导致假完成或缺图 |
| 当前 GPU 工作集硬上限 | **512 MiB**，分配前校验；超限直接报错，不静默丢弃要素或无限增长 |
| Worker 精确三角化缓存 | **64 MiB** 且最多 **20,000** 条（LRU），独立于 256 MiB GPU 预算，源移除或销毁时释放 |
| 冷帧面边界依赖 ID 表 | **32 MiB** 上限，超出时切换保守成组策略 |
| 源数据与图片/文字缓存 | 独立计量，不并入几何预算 |

诊断入口：

- `painter.stats.memory` 分项统计已知载荷，`nominalKnownGpuBytes` 汇总已知 GPU 字节数（驱动实际显存总占用需通过系统工具另行采集）。
- `map.ctx.render._painter.stats.presentation` 记录 `presented`、`partial`、`complete` 与 `replays`。
- `fillFrameCandidates` / `fillFrameSubmitted` 记录三角形候选与实际提交数；`geometryChunks.triangulation` 记录 Worker 三角化缓存命中与淘汰。

## 2.5D 地面透视（实验入口）

正式 View API 仅使用二维 `AffineTransform`。带 `pitch`（0°–60°）和 `bearing`（`[-180°, 180°)`）的地面透视相机通过独立实验入口 `examples/luma-25d/` 及内部类 `PerspectiveTransform` 提供，仅支持 WebGL2 与 WebGPU：

- 相机中心锚定在源 CRS 平面地面上，焦距固定为视口 CSS 高度的 1.5 倍；`pitch=0, bearing=0` 时退化为二维视图。
- 面与 RGBA 影像采用齐次投影与透视校正 UV，在透视除法前裁剪与相机平面相交的线段并隐藏相机背面的点；点符号、线宽与文字保持屏幕 CSS 尺寸且面向屏幕。
- 点聚合与描边过滤依据倾斜视口近侧采样尺度及透视投影坐标计算，缓存键包含倾角与方位角；出现相机平面交叉或数值溢出时回退到原始几何。
- 原生 UInt8/UInt16 栅格在片元着色器中反算地面坐标采样，并为每个不相交覆盖区域分配独立 uniform buffer。

## 本地验证与示例入口

运行 `pnpm examples:luma` 启动本地示例预览服务（默认 `http://127.0.0.1:4187/mapseekai/emap/examples/`）。页面顶部提供 `Canvas2D` / `WebGL2` / `WebGPU` 切换栏，切换时更新 `?renderer=canvas2d|webgl2|webgpu` 并重载页面（保留其余查询参数与锚点；重载后需重选本地文件）。

- **正式示例**：全部支持三后端，默认 `webgl2`。
- **专用实验页**：`luma-benchmark`（三后端 A/B 对照）、`luma-raster`（Canvas2D 走正式栅格，GPU 走原生数值纹理）、`luma-25d` 与 `luma-vertex-editing`（仅 GPU）。

自动化验证入口：

```bash
pnpm exec playwright test test/browser/map-renderers.spec.mjs test/browser/map-progressive.spec.mjs
pnpm exec playwright test --config playwright.luma.config.mjs luma-25d.spec.mjs
```

- `test/browser/map-renderers.spec.mjs` 覆盖三后端带孔面、父过滤、样式缓存、源顺序、顶点编辑与撤销、异步初始化失败及分数 DPR 无接缝拼接。
- `test/browser/map-progressive.spec.mjs` 通过合成截图验证渐进出图、半透明不重复叠加、面边界同步、超大面三角形裁剪与手势中补图。
- Node / jsdom 单元测试中依赖 Canvas 的用例须显式传入 `renderer: 'canvas2d'`。
