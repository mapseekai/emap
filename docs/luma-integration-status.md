# luma 集成现状

## 正式地图入口

`Emap.create` 支持 `renderer` 参数取值为 `canvas2d`、`webgl2` 或 `webgpu`，默认使用 `webgl2`。渲染器通过原生 Cordis `painterFactory` 接入正式图层与编辑服务。具体细节与验收范围见 [正式三后端](renderer-backends.md)。本文档描述当前代码状态，不沿用旧报告中未提交的实验状态。

## 已接入正式主链路

点、线、面要素直接通过 GPU 绘制，同时保留 GPU 缓冲复用、原有的 `PointLod`、源图层顺序、过滤条件与属性样式。附属文字采用 [MSDF 与 HarfBuzz](luma-labels.md)，[点图片符号](luma-icons.md) 复用点坐标缓冲。[Symbol 样式映射](luma-symbol-style.md) 沿用 `symbol.layout`、`paint`、`labeling` 与 `images` 结构，不新增图层树节点。既有的 GeoTIFF 读取、重投影、着色与渐进瓦片流程通过所选 Painter 合成显示，要素选择与编辑仍由正式地图服务管理。矢量主图由 GPU 直接绘制，编辑覆盖层则使用独立的 Canvas2D 画布。

## 正式地图性能优化

在正式版 WebGL2 与 WebGPU 后端中，导航过程直接复用已驻留的 GPU 几何按当前相机重绘，并在手势操作期间补齐缺图与更新文字；Canvas2D 保留原有的自适应快照策略。弧段和候选边界的准备工作已纳入两级缓存，避免在命中 GPU 缓冲前重复遍历，详见 [正式地图性能优化](luma-formal-performance-optimization.md)。此优化未改变点 LOD 密度或原始数据精度。

正式版大数据渲染已接入 [稳定分块、几何 Worker 与屏幕缓存](luma-formal-geometry-chunks.md)。同一源版本下可复用重叠的可见分块，长线与面以小 buffer 提交，已就绪分块按原图层顺序渐进显示。[渐进渲染](luma-progressive-rendering.md) 还补齐了超大面内部三角形裁剪、Worker 要素三角化缓存、手势期间的有界补图以及保持 CSS 字号的注记预览，不再仅靠变换旧截图来响应缩放。针对 Brandenburg 五百万要素文件的三后端专项测试已经完成，具体测试路线、已修复问题及剩余延迟见 [真实大文件验收](brandenburg-stress-test.md)；目标设备与数据集应按相同方法验证资源用量。

[GeoPackage 4× 与回全图优化](geopackage-zoom-performance.md) 降低了显示几何准备阶段的开销，同时维持单 Worker、默认精度和既有内存预算。但返回全图时，已遭淘汰的旧视图几何仍可能需要重建。

## 实验入口与配置

- [2.5D 相机](luma-25d.md) 与 [2.5D 性能](luma-25d-performance.md)：在 `luma-25d` 入口中配置 `pitch` 与 `bearing`；正式 View API 仅使用二维相机。
- [动态整数栅格](luma-raster-dynamic.md) 与 [源块与 halo 复用](luma-raster-block-reuse.md)：`luma-raster` 和 `luma-25d` 提供原生整数 GPU 纹理路径；正式地图采用瓦片合成路径。
- [完整精度基线](luma-full-precision-performance.md)、[点优化](luma-point-optimization.md)、[点 LOD](luma-point-lod.md)、[线优化](luma-line-optimization.md)、[屏幕过滤](luma-canvas-screen-filter.md)、[快照导航](luma-fast-navigation.md) 与 [退远缓存](luma-zoom-out.md)：这些文档分别记录对应实验版本的性能数据；正式 Painter 的性能评估以正式链路实测结果为准。
- [顶点编辑实验](luma-vertex-editing.md)、[局部刷新](luma-editor-refresh.md) 与 [深缩放精度](luma-zoom-precision.md)：保留专用 Worker、局部 patch 和三角网缓存的实验验收；正式地图的编辑仍使用原有的命令与历史服务。

## 使用

运行 `pnpm examples:luma` 启动示例服务。正式入口包括 `mixed-data-viewer` 与 `geotiff-viewer`，实验入口包括 `luma-benchmark`、`luma-vertex-editing`、`luma-raster` 与 `luma-25d`。GPU 设备创建失败时不会静默降级，宿主如需提供兼容路径，应在创建地图时显式指定 `canvas2d`。

## 后续整合重点

大型矢量的有界分块 Worker 已合入正式 API。后续工作应基于真实超大文件继续验收数据导入、业务索引与极端单要素限制，随后再分别推进原生整数栅格以及正式相机与交互能力的接入。三后端正式接入与各实验能力继续按分项验收。

## 超大文件专项验证

[Brandenburg 完整导入与压测](brandenburg-stress-test.md) 已分别验证了 Canvas2D、WebGL2 与 WebGPU 三种后端。修复补齐了帧收集期间的几何驻留保护以及冷近景下的上传存储裁剪，源文件和默认预算保持不变。当前在这份大文件上，GPU 后端的完整更新等待仍慢于 Canvas2D，稳定性通过与性能是否达标需分开报告。

## 二进制批次效率改进

[二进制几何与稳定描边缓存](luma-binary-batch-optimization.md) 补齐了平坦数据处理、保守精度档位、紧凑子块范围、调度与淘汰复用以及元数据注册 LOD 复用。默认描边网格的相位可能发生变化，源坐标保持不变；具体性能以新一轮 Brandenburg 改前改后对照实测为准，不沿用早期的稳定性验收数据作为新跑分。

## 几何缓存与批次效率

正式 GPU 后端新增了数值键 LRU、稳定 Morton 基数排序、带对齐统计的 uint16 分块索引、细粒度裁剪后的有界描边合批以及跨 LOD 计划保留。精度、样式顺序与原 GPU 预算维持不变。具体实现、验证情况及测量边界见 [几何效率改进](luma-geometry-efficiency.md)。

## 有效描边与共享缓冲页

正式二维不透明实线减少了无效实例并预计算连接；符合条件的填充与描边在首次上传时即使用共享缓冲页，并仅合并相邻且兼容的区间。原有 MSAA、源数据与预算保持不变，同时明确记录了稀疏浮点边缘差异及冷准备阶段的权衡交换。实现细节、CPU 与 GPU 分别计时、共享页内存与资源回收见 [描边与缓冲页](luma-stroke-rendering.md)。

## 绘制命令与稳定帧复用

正式绘制流程增加了有界的有序命令计划、作用域样式复用以及 WebGPU 原生 MSAA4 bundle 桥接，并改进了空闲区间的拆分合并与已完成帧的缓存维护。逻辑绘制次数仍按实际 draw 调用统计，CPU 提交耗时减少并不等同于 GPU 着色开销同比下降，详见 [命令复用](luma-render-commands.md)。

## 描边驻留与物理页顺序

不透明实线采用无损的 XY 与高低位分组存储，严格保留非零低位；同一绘制作用域内按物理页组织数据，其他透明线、虚线及图层顺序保持不变。命令失效范围按实际 mesh 依赖缩小，不再连带清空无关图层。具体实现、改前改后实测及剩余边界见 [描边格式与驻留](luma-stroke-residency.md)。

## 几何准备吞吐

正式 GPU 将小任务合并为带有总量上限的 Worker 消息，并在原生弧长可安全估算时减少一次坐标扫描。逻辑块仍保持独立，首批任务立即反馈，取消与资源预算规则不变，Worker 数量和显示精度维持原设置。实现细节、同路线实测数据及输入与输出内存边界见 [几何微批次](luma-geometry-throughput.md)。

## 已驻留描边范围与部分区间合批

描边仅筛选安全包络内的已有实例，原始坐标与长线布局不变；同色面页与裁剪后的连续区间共享绘制计划。非等比导航下禁用不兼容的描边包络，不跨越过滤空洞与已回收区间。实现细节、实测数据与边界说明见 [范围合批](luma-selected-range-batching.md)。

## 审查后三批修复

[审查修复记录](luma-audit-fixes.md) 记录了资源回收、异常清理、文字缓冲复用、可取消上传切片、Worker 输出副本以及管线预热等方面的改进。正式 GPU 后端对规范二值 alpha 的 RGBA 瓦片可绕过 Canvas 路径，而连续 alpha 通道与缓存压力下的合成仍保留兼容路径，不等同于原生整数纹理实验已全部接入正式链路。
