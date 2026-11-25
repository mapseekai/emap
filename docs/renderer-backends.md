# 正式地图的三后端接入

## 创建方式

```ts
const map = await Emap.create({
  container: 'map',
  renderer: 'webgl2', // 默认；canvas2d / webgl2 / webgpu
  // 构建工具重排资源时显式指定；同时部署该 Worker 同级的 msdf/ 目录。
  msdfWorkerUrl: '/assets/emap-msdf-worker.js',
  geometryWorkerUrl: '/assets/emap-geometry-worker.js',
  screenPathFiltering: true, // 大数据不透明实线的显示优化
});
map.getRenderer();
```

渲染后端在创建地图时确定，切换后端需要重新创建地图。当 GPU 不可用或初始化失败时，创建过程会直接拒绝并清理已分配的资源；如果宿主需要兼容路径，应显式传入 `canvas2d`。默认渲染器变更属于行为变化，旧宿主只需保留 `renderer: 'canvas2d'` 即可继续沿用原有的绘制链路。在 headless 或 empty 模式下不会创建 GPU，`getRenderer()` 返回 `null`。显式传入自定义的 `painterFactory` 仍会覆盖默认 Provider。

## 所有权与调用链

调用链路从 `Emap.create` 开始，依次经过原生 Cordis 的 viewer 或 editor preset、`provider.renderer` 与 `painterFactory`，再进入异步 `CanvasRenderService.initialize`，最终创建主 Painter 与独立的覆盖层 `CanvasPainter`。

GPU 主 Painter 直接复用已验证的 `GpuRenderer`：点与图标复用原始坐标缓冲，路径使用 `pathGeometry` 和 `PathRangeIndex`，填充使用保留各要素与孔洞信息的 `polygonGeometry`，文字则使用 MSDF atlas。`CorePainter` 新增了可选的 `finishFrame`、`dispose`、`createLabelAtlas` 与 `clearGeometryCache` 等接口，旧的同步 Painter 无需实现 GPU 生命周期。主帧始终在 `finally` 块中结束并提交，编辑覆盖层维持原有的交互与历史记录逻辑。

三种后端的点样式保持一致的语义：半径为 0 时隐藏，空心点描边宽度为 1 CSS 像素，半透明点逐点叠加。Canvas2D 不再将显式指定的半径 0 改成默认值，也不再继承上一个线图层的描边状态。当 MSDF 字体缺失字形时，整段文字改用浏览器位图回退并由 GPU 合成，正常文字继续走 MSDF，混合文字保持原有的绘制顺序。`missingGlyphs` 与 `bitmapFallbackLabels` 分别统计缺字数量与实际回退数，细节见 [标注字体与预算](luma-labels.md#字体资源)。

初始化期间原生 Provider 保持 LOADING 状态，依赖它的 Handler 会在真实 Painter 就绪后才激活。若根 Context 被提前释放，尚未完成的创建流程将被取消；迟到返回的 Painter 必须立即销毁，不再挂载回 DOM。

## 缓存与正确性

几何缓存按 source、layer、编辑版本、原始输入身份、可见要素或 LOD 分量索引以及弧段保留级别建立索引键。颜色、点半径、图标大小或角度等 paint 属性不进入几何缓存键；属性过滤或几何修改产生新的选择集或版本号时，系统才会重建几何。

小几何缓存预算为 256 MiB；分块缓存将小几何占用合并计入这一软预算，保护当前所需分块并优先淘汰非可见数据。当前工作集的硬上限为 512 MiB，超限时系统明确报错，不会通过无限缓存或省略要素继续绘制。源数据与 Worker 暂存空间另行计算。图片资源由 source 或 icon 所有者与当前帧共同管理，稳定的栅格瓦片标记为 immutable 后不再逐帧上传。源顺序、显示过滤、要素选择、编辑、undo 与 redo 以及附属 symbol 映射全部通过正式地图服务处理。

## 正式 GPU 导航与弧段准备优化

在导航期间，WebGL2 与 WebGPU 直接使用已驻留的 GPU 缓冲按当前相机重绘，点、图标和文字不会随快照放大而失真。导航过程会合并最新的视口规划，Worker 持续处理有界任务，使新区域在松开鼠标前就能陆续补齐。文字采用地面锚点与 CSS 偏移做预览，再通过异步布局补充新的候选标注，并在手势结束后校准最终视图。Canvas2D 以及未实现原生导航的自定义 Painter 则保留既有的自适应快照机制。样式、过滤条件、显隐状态与源数据的变更仍会使相关旧内容失效；GPU 操作失败后会丢弃失效命令。详见 [渐进场景与原生导航](luma-progressive-rendering.md)。

正式 Canvas2D 主图将大矢量绘制拆散到多个动画帧中，借助额外一张视口大小的暂存画布保持绘制顺序，全部完成后再统一替换可见画面。小任务仍同步完成；导航、数据变更或销毁操作会取消未完成的旧任务。注册了绘制 Pass 的帧保留同步绘制方式，使回调内的图片使用与释放语义保持不变。由于空间索引、样式准备及单次原生 `fill` 或 `stroke` 仍可能占用主线程，分帧并不代表总耗时必然缩短。

普通高亮与顶点悬停绘制在独立覆盖层上，不会重画未发生变化的数据层。当图层使用静态样式且逐要素混合状态稳定时，Canvas2D 对局部删除操作可执行区域重绘；遇到描边批次、过滤、标签、导航或未完成帧等不满足条件的场景时，仍回退到完整重绘，撤销和重做也保持完整重绘。

弧段缓存拆分为“准备条件”和“实际几何”两级。在相同的视口、几何版本与有序输入选择下，系统会跳过重复过滤与候选要素展平；视口变化后会重新判断选择集，若选择结果相同则继续复用原 mesh。准备结果仅对可验证的 Viewport 谓词进行缓存，外部有状态闭包仍逐次计算。系统保留输入 ID 内容的副本以支持原地修改检测，并将源、图层、编辑版本和弧段保留级别纳入失效条件。普通边界维持原有的正向 arc 方向，样式桶路径保留有符号方向，不改变虚线与箭头语义。新增的选择副本纳入同一 256 MiB 预算并随其 owner 释放，未增设无界缓存。

以上均属于正式共享渲染层的默认行为，无需在每个示例中单独设置私有开关。详见 [性能优化与验收](luma-formal-performance-optimization.md)。

## 正式能力与实验入口

- 正式主画布已接入点、线、面、图片符号、MSDF 文字、既有栅格瓦片合成、过滤与样式以及选择与编辑。
- 普通高亮、编辑手柄、绘制预览和测量文字运行在独立的 Canvas2D 覆盖层上。
- 正式 View 使用二维 `AffineTransform`；`pitch`、`bearing` 和专用透视相机通过 `luma-25d` 实验入口配置。
- 正式 `RasterRenderService` 继续沿用既有的 CPU 与 Worker 着色和重投影流程，结果通过所选后端显示；原生整数纹理与 halo 复用则由 `luma-raster` 和 `luma-25d` 专用路径提供。
- 大矢量的正式 Painter 已接入稳定分块、独立几何 Worker 以及不透明实线的屏幕缓存。主线程仍承担协作式成员规划与坐标包复制工作，数据导入与首次业务索引建立不属于几何 Worker 的职责。多彩图标保留原始重叠顺序，就绪分块按图层顺序渐进重绘，保守三角形范围索引减少了超大面的绘制开销，Worker 精确要素缓存则复用未变化的三角化结果。详见 [渐进渲染](luma-progressive-rendering.md)。
- 由于正式链路与实验实现存在差异，旧的 benchmark 报告不能直接等价为新正式地图的性能数据，后续迁移优化必须在同一真实数据上分别测量。

## 手工入口

运行 `pnpm examples:luma`，然后打开 `/mapseekai/emap/examples/` 中的任一示例页面。所有示例页顶部都提供 Canvas2D、WebGL2 与 WebGPU 切换按钮，当前选中的按钮保持高亮，默认选中 WebGL2。正式地图通过 `renderer: getExampleRenderer()` 将 URL 中的选择显式传给 `Emap.create()`，涵盖共享 DuckDB 示例运行器、多实例 Cordis 检查器以及重建地图的 Worker 示例，且不修改库的全局构造器。

点击按钮会修改当前页面的 `?renderer=canvas2d|webgl2|webgpu` 查询参数并重新加载页面，同时保留其他查询参数与 URL 锚点。页面重载后需要重新选择本地文件，因此切换前应先保存编辑，避免未保存的改动丢失。点击已选中的按钮不会触发重载。工具栏先于设备创建过程挂载，即使 GPU 初始化失败，用户仍可点击 Canvas2D 重新打开正式示例。原有的 `geotiff-viewer` 与 `mixed-data-viewer` 侧栏下拉菜单已合并至顶部统一按钮，不再维护两套设置。

专用实验页继续使用各自的渲染管线，不能用于替代正式 API 验证：

- `luma-benchmark` 支持三种画面，保留原有的 A/B 切换逻辑并同步顶部状态。
- `luma-raster` 支持三种栅格绘制路径：Canvas2D 走正式栅格流程，两个 GPU 后端走原生数值纹理路径。用于同步相机与交互的辅助 Emap 固定使用 Canvas2D，不会将隐藏的 GPU 主画布冒充为 Canvas2D 对照。
- `luma-25d` 与 `luma-vertex-editing` 的专用管线仅支持 WebGL2 和 WebGPU，其 Canvas2D 按钮处于禁用状态并标注“仅 GPU”。正式的 `vertex-editing` 示例不受此限制，支持全部三种后端。

实验中旧的 `?gpu=webgl|webgpu|canvas` 与 benchmark `?renderer=canvas` 链接仍可正常解析，但新的显式 `renderer` 参数优先级更高；切换渲染器时会同步更新旧 GPU 参数，避免两套设置产生冲突。

响应式工具栏支持自动换行，浮动页头会根据实际高度调整地图容器与侧栏位置。切换按钮支持键盘 Tab 和 Enter 操作，通过 `aria-pressed` 报告选中状态，禁用项也配有明确说明。

## 验证

`test/browser/map-renderers.spec.mjs` 使用真实的三种后端覆盖了带孔面、父过滤、样式缓存、源顺序、顶点编辑与撤销、异步初始化失败以及已发布的 ESM 与 MSDF 资源。Node 与 jsdom 环境下的 Canvas 专属测试显式指定 `canvas2d`，避免用假的 Canvas 上下文冒充 GPU。旧浏览器像素测试通过 `ImageBitmap` 读回像素，以免在 GPU canvas 上申请第二种渲染上下文。

在切换默认渲染器前补充的回归测试还覆盖了撤销后再次拖动顶点的场景：提交历史可能同步清除悬停状态，完成拖动时使用已捕获的要素信息，从而避免读取空对象。

在分数 DPR 环境下，渲染器先按实际整数 backing 宽高计算设备比例，再统一对齐图片四边与 scissor 区域，防止按名义 DPR 计算导致瓦片边界出现半像素未覆盖问题。三种后端均已覆盖混合分辨率与半透明渐进覆盖的无接缝拼接回归测试。

实时顶点拖动沿用原有的数据版本策略；当实际几何发生修改时，通过源级失效信号清除 GPU 几何缓存。仅悬停或预览状态改变时只更新覆盖层，不会触发未编辑源的重新准备或上传。

## 超大 GeoPackage 压测与存储边界

[Brandenburg 专项报告](brandenburg-stress-test.md) 使用同一完整文件测试了三种后端，且未改写源数据。在帧收集期间系统保护稍后才登记的图层请求，并在判定完成状态时核对实际 GPU 驻留情况，防止超预算淘汰后出现假完成或缺图。冷近景下的面缓冲由 Worker 在保守覆盖范围内压紧后上传，已驻留的完整缓冲则直接复用，整个过程未提高几何预算。该超大文件目前仍存在明显的导入耗时与 GPU 完整补图延迟，具体数值与 Canvas2D 对照数据见上述专项报告。

## 当前二进制几何路径

大数据的正式 Worker 已采用平坦 XY 与 offsets 路径以及源锚点描边档位，小几何的同步绘制路径继续保留。当前批次组织、半像素显示误差及优化前后的对照结果见 [二进制批次优化](luma-binary-batch-optimization.md)。

## 几何缓存与批次效率

正式 GPU 后端新增了数值键 LRU、稳定 Morton 基数排序、带对齐统计的 uint16 分块索引、细粒度裁剪后的有界描边合批以及跨 LOD 计划保留。计算精度、样式顺序与原 GPU 预算保持不变。具体实现、验证结果及测量边界见 [几何效率改进](luma-geometry-efficiency.md)。

## 有效描边与共享缓冲页

正式二维不透明实线减少了无效实例并预计算连接，适合的填充与描边在首次上传时即使用共享缓冲页，并仅合并相邻且兼容的区间。原有 MSAA 设置、源数据和预算保持不变，同时明确记录了稀疏浮点边缘差异及冷准备阶段的权衡交换。实现细节、CPU 与 GPU 分别计时、共享页内存与资源回收见 [描边与缓冲页](luma-stroke-rendering.md)。

## 有序绘制计划与 WebGPU 命令复用

正式 WebGL2 与 WebGPU 后端复用相同的有序 mesh 与可见范围提交计划。WebGPU 对满足条件的面与不透明 MSAA 描边自动录制命令 bundle 并保留四倍采样，其余绘制继续走原有管线，无需额外创建参数。资源与范围变化能够正确触发失效，过滤、图层顺序、文字与栅格状态不会被旧 bundle 覆盖。统计口径、内存边界与同数据实测结果见 [绘制命令优化](luma-render-commands.md)。

## 描边驻留与物理页顺序

不透明实线采用无损的 XY 与高低位分组存储，严格保留非零低位；同一绘制作用域内按物理页组织数据，其他透明线、虚线与图层顺序保持不变。命令失效范围已按实际 mesh 依赖缩小，不再连带清空无关图层。实现细节、优化前后实测及剩余边界见 [描边格式与驻留](luma-stroke-residency.md)。

## 几何准备吞吐

正式 GPU 将小任务合并为带有总量上限的 Worker 消息，并在原生弧长可安全估算时省去一次坐标扫描。逻辑块继续保持独立，首批任务仍立即反馈，取消与资源预算规则不变，Worker 数量和显示精度也维持原设置。实现、同路线实测数据及输入与输出内存边界见 [几何微批次](luma-geometry-throughput.md)。

## 已驻留描边范围与部分区间合批

描边仅筛选安全包络内的已有实例，原始坐标与长线布局保持不变；同色面页与裁剪后的连续区间共享同一绘制计划。非等比导航下系统会禁用不兼容的描边包络，避免跨越过滤空洞与已回收区间。实现细节、实测结果与边界说明见 [范围合批](luma-selected-range-batching.md)。

## 资源与显示缓存诊断

GPU 后端通过 `painter.stats.memory` 分项统计已知载荷，并通过 `nominalKnownGpuBytes` 汇总已知 GPU 载荷，驱动实际的显存总占用仍需另行采集。正式栅格的可选像素上传保持与旧 Painter 兼容，连续 alpha 通道保留 Canvas 语义。具体覆盖范围、数值与测试情况见 [三批审查修复](luma-audit-fixes.md)。
