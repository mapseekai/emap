# luma 审查修复记录

本轮工作补齐了资源回收、文字缓冲复用、可取消上传与栅格像素上传四项能力。基线提交为 `d43b18f9`，保存了审查时尚未提交的实现。三批修复分三次提交，未推送或发布。

## 第一批：资源生命周期

Painter 按帧使用期回收普通样式和 dash 纹理。原生 bundle 重放时先标记所用的 uniform；当未使用的命令计划退出时，渲染器会在 pass 提交后再释放旧 uniform。图片在自动淘汰、尺寸变化、显式调用 forget 和 clear 时共用同一个解绑入口，WebGL 路径不再比较不存在的 `imageSampler` 字段。销毁流程不再尝试呈现待提交帧，即使单个资源清理失败，也会继续清理其余独立资源和设备。

`painter.stats.memory` 分别统计 geometry、styles、dash、shared、text、image 与 attachment。`nominalKnownGpuBytes` 不包括交换链、驱动开销和 CPU 缓存，其中的 depth24plus 按每采样四字节估算。既有的 `liveBufferBytes` 继续保持几何口径，避免破坏现有调用方。

本次修改移除了旧的 `drawMeshBatch` 并将测试迁往 `drawMeshSequence`，同时删去了未使用的 shader `uniformTypes` 及对 `@luma.gl/engine` 的直接依赖。Painter 不再构造从不比较的内容指纹，仅保留真正参与失效判断的 `owner.content`。单张瓦片绘制复用了批量路径的 `uploadRasterTile` 和 `commitLoadedTile`。

第一批修改后，类型检查、324 条相关单元测试与 41 条既有正式地图浏览器回归全部通过，新增的双后端 300 次样式切换及删除源后的内存回归也已通过。生产构建、示例构建以及布局、契约和架构检查同样通过。

## 第二批：交互分配和可取消上传

MSDF 与 bitmap 文字渲染会保留足够容量的实例 Buffer 和 VAO，并共用一个有界的 CPU staging 数组。相机变化时仍会执行成员、顺序、碰撞与 atlas generation 检查并上传必要的位置数据，因此纯导航还不是 uniform-only 模式，标签裁剪也不会跳过。缓冲容量只在需要增长时扩大，未使用的批次会及时释放。统计项新增了 `bufferAllocations`、`reusedBatches` 和 `stagingBytes`，分别记录分配次数、复用批次以及 CPU 工作缓冲大小。

上传单个 `GeometryResult` 时，调度器按 mesh 检查 4 ms 和 2 MiB 的切片预算。流程会先预留全部载荷预算，把部分上传的缓冲归入 building entry，在全部完成前画面只显示旧的 fallback；若上传取消或失败，系统会回滚已上传的 mesh 和对应预算。这里的 4 ms 是让步检查阈值，只有单次原生 `buffer.write` 完成后才会进行下一次检查。统计项新增了 `peakResultBytes`、`pendingUploadBytes`、`uploadCpuMs`、`maxMeshUploadMs`、`maxUploadSliceMs` 和 `uploadYields`。

第二批修改后，342 条相关单元测试通过；浏览器测试 67 条通过，1 条因环境条件跳过。在 Apple M4 与 Chrome 153.0.8010.53 上对两个后端执行同一组 120 个标签、370 个字形的 20 步平移测试，新增 GPU Buffer 和 VAO 数量从审查时的各 20 个降至 0，实例写入保持 20 次，atlas 上传保持 1 次。CPU staging 占用为 32,560 字节，正常销毁后降为 0。这里没有把上述数据换算为整体 FPS 倍率。此外，构建、示例构建、类型、布局和架构检查全部通过，上传取消与失败回滚、旧 fallback 展示以及完整 entry 提交都有回归测试覆盖。

## 第三批：中间副本、管线与栅格上传

非索引几何的各 mesh 共享一个精确大小的 Worker 派生 backing buffer。传输时会对 transfer list 去重，大 backing 上的小视图先收紧一次再转移，源坐标与要素三角化 cache 绝不随输出转移。面几何按 mesh 产出并立即执行 storage clipping，不再同时保留 `full[]` 数组和裁剪后的完整数组。在一百万 path 实例的测试中，共 16 个 mesh，实例和邻居数据不变，输入与输出同时可达的顶点 backing 内存从 56,001,428 B（17 块）降到 28,000,084 B（1 块）。Worker heap 与显存峰值仍需分别采集。

默认初始化创建的管线从 16 套减为 13 套，三套 `*-reference` 管线只在明确开启诊断模式时才创建。普通生产管线仍会预热，避免把编译开销延迟到首次手势操作。MSAA4 和两种 shader 语言均保留。

正式 GPU painter 提供了可选方法 `drawRasterPixels`。常规不透明或 NoData RGBA 瓦片使用 `ImageData` 的精确自有快照并通过 `Texture.writeData` 直接上传，同时保留一份 CPU 显示缓存用于缓存复用和设备恢复。该流程包含显示像素快照与上传两个步骤；原生整数纹理走独立的实验路径。Canvas2D 和自定义旧 painter 无需实现这一新能力。

像素对照发现，用任意原始 RGBA 直接替换 Canvas 会改变透明边缘。因此泛型输出在准备阶段会检查 alpha，将 alpha 为 0 处的隐藏 RGB 归零，连续 alpha 瓦片则继续走原有的 Canvas 量化路径。GeoTIFF Worker 在生成瓦片时会标记 `canonicalBinaryAlpha`，UI 收到后不再重复扫描已知规范的输出；其他数据源默认没有该标记，仍走检查路径。这个可选标记属于生产者契约，UI 不会猜测第三方数据源的行为。在内存压力下，旧视图合成仍使用有界 Canvas，临时的 pixel-to-Canvas 转换逐张释放，不保留双份缓存。

栅格统计新增了 `performance.pixelPreclassifiedTiles`、`pixelPreparedTiles`、`pixelAlphaFallbackTiles`、`canvasPreparedTiles`、`pixelPrepareMs`、`pixelCacheBytes` 与 `canvasCacheBytes`；GPU 统计新增了 `pixelTextureUploads` 和 `pixelTextureUploadedBytes`。读取、解码、重投影和着色的原有计量口径不变。

在合成像素对照测试中，两个后端、两种 alpha 模式、两种 resampling 与两种 opacity 组合共 16 组 RGBA 图像均做到逐像素零差异。针对固定 60 张 256×256 预分类瓦片执行准备、上传与绘制的 burst 对照测试，WebGL2 原路径完成约 55–58 ms，直传约 58 ms，主要收益体现在数据直传；WebGPU 控制组约 22–24 ms，直传降至约 12–16 ms，但其 CPU 提交时间从约 5–6 ms 升至 10–11 ms。该测试做了两轮反向次序测量，反映的是 burst 耗时而非连续手势 FPS，目标设备需用相同方法复测。初版泛型双扫描消耗了额外的 UI 线程时间，现已通过在生成端预先分类修正了内置数据源的热路径，且没有掩盖测量中的差异。

## 最终验收

- 全量 Vitest 运行通过了 293 个文件中的 4,195 项测试；另有 56 项按环境或集成开关跳过，不计入通过数。
- 最后补跑的 luma、几何、栅格与 GeoTIFF 专项测试共 55 个文件、492 项全部通过。
- 第三批浏览器回归共有 97 项选定用例通过：59 项正式地图、命令、描边、渐进渲染、内存与合成像素用例通过，34 项真实文件及文字、2.5D 用例通过，另有 4 项正式地图真实 GJ 与 FUS 原图的直接像素缓存与 Canvas 回放对照通过且均有可见像素。动态数值栅格覆盖了 DPR 1、1.25 和 2，沿用原有数值容差。
- 新增的 16 组合成像素与 4 组正式真实文件对照，在各自固定视图下 RGBA 逐像素一致，结论仅适用于这些固定数据与视图。
- 生产构建、示例构建、bundle smoke、类型与公共契约、测试布局、API 导出、架构以及 `docs:verify` 均已通过。
- 浏览器环境为 Apple M4 上的 Chrome 153.0.8010.53，明确使用了 WebGL2 和 WebGPU；未在 Windows 上运行。正常销毁及上传取消与失败场景均有回归覆盖；已知载荷计数不代表完整的浏览器 heap 或驱动显存占用。

执行日志、对照 JSON 和截图保存在本机 `/tmp/emap-luma-fixes-z9lu2v32`，详细终端日志以 `/tmp/emap-luma-fix-*.log` 命名。本次没有推送、发布或修改测试原始数据。
