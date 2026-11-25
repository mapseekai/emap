# luma 线渲染优化与真实数据验证

日期：2026-09-20。本文已更新为本轮最终候选源码的复测结果，不混用之前的 LOD 或点渲染测试。

## 本阶段的线绘制能力

本阶段范围为 `luma-benchmark` 和 `luma-vertex-editing` 两个实验示例，默认 emap viewer 与 editor 仍使用 Canvas。渲染权威数据继续使用原生 mapshaper dataset，不把 Arrow 加入生产数据链路。

实现参考了本地 `deck.gl-geoarrow` 的 `GeoArrowPathLayer` 及其 deck.gl 9.3 `PathLayer`，使用连续二进制坐标、路径偏移以及六顶点十二索引的连接包络。GPU 缓存复用原始 Buffer，不会因平移或缩放而重建。

默认情况下，支持多重采样的不透明实线启用圆角连接、圆头和 MSAA；相邻同色绘制利用私有覆盖深度跳过重复写入，并关闭这部分不必要的透明混合。不同颜色、半透明要素、点、面和栅格会形成绘制顺序边界，合批不跨越这些边界。

半透明和虚线路径继续走原有的解析描边，无 MSAA 时也回退到原有路径。箭头仍属于既有的 segment pipeline，由既有路径提供。

本轮同时修正了顶点着色器：先对源坐标高低位求差，再计算方向，且只投影当前顶点，避免先对四个绝对位置分别投影再相减。着色器会提前跳过用于填充的无效实例，同时保留原始短线段。

线与面不启用 LOD、不做半像素吸附，也不省略小图斑或短边；点背景则保留已完成的 3 CSS px PointLod。选择、编辑、撤销与重做以及导出均使用原始坐标。

## 精度与模式

`auto` 为优化后的 MSAA 路径；界面中的 `reference` 使用同一套 MSAA 几何但关闭覆盖优化；`legacy` 则使用旧的解析描边。旧版与新版的原始几何、线宽和 DPR 相同，但抗锯齿和连接计算不同，像素差异按下述对照方式测量。精确像素对照仅在 `auto` 与同属 MSAA 的 `reference` 之间比较，半透明和虚线回退路径则与 `legacy` 对照。

专项脚本中的 `--modes reference` 指向外部 `GeoArrowPathLayer`（需配合 `--reference-dir`），而 `--modes standard` 才对应界面中的 `reference` 模式。

## 实测条件

测试环境为 Apple M4、16 GiB 内存与 Headless Chrome 153，CSS 绘图区 1238×450，DPR 1.25，4×MSAA，四个 luma 包均锁定为 10.0.0-alpha.1。浏览器测试串行运行，原有服务未停止，机器同期运行其他服务。

测试完整加载了 `big.geojson`、`lucc.geojson` 和 `building.geojson`。其中 `big` 包含 23,044,680 个原生顶点与 22,550,788 条非零线段，`lucc` 包含 3,932,506 个顶点与 3,724,779 条非零线段，`building` 包含 1,263,385 条非零线段。

下表为固定视图、仅绘制描边的结果，每组预热 6 帧并采样 20 帧。`big` 线宽设为 1.2 CSS px，面边界设为 0.6 CSS px，透明度均为 1。远景为 `fit×exp(-3.2)`，近景为 `fit×16`。整场景 ABBA 导航帧率另行测量。

FPS 为 `1000 / 平均 rAF 间隔`，CPU 指 JS 绘制与提交耗时，GPU 完成帧数与执行耗时需独立测量。像素回读和截图排除在计时外；SHA 校验预读了文件，因此保留了文件系统缓存。

| 文件 | API | 完整范围（旧解析 / 优化） | 远景（旧解析 / 优化） | 近景优化 |
|---|---|---:|---:|---:|
| big.geojson | WebGL2 | 3.83 / 9.84 | 0.87 / 7.06 | 60.01 |
| big.geojson | WebGPU | 3.28 / 7.50 | 0.88 / 7.69 | 60.01 |
| lucc.geojson | WebGL2 | 19.05 / 57.13 | 2.71 / 42.85 | 60.01 |
| lucc.geojson | WebGPU | 17.65 / 33.33 | 2.72 / 37.50 | 59.99 |
| building.geojson | WebGL2 | 50.00 / 59.99 | 5.71 / 59.99 | 59.99 |
| building.geojson | WebGPU | 34.29 / 60.01 | 5.74 / 60.01 | 60.01 |

`big` 的完整范围和极远景仍只有约 7–10 FPS，未达到流畅交互，这一视距仍需继续优化。LUCC 边界改善明显，building 基本达到本次显示节奏上限。近景仅提交可见分块，因此该帧率对应可见分块的表现，源数据中的 2,300 万顶点依然完整保留。

## 实际 GeoArrowPathLayer 对照

本地参考库提交为 `b3b93c3821d26a386a5ed44f74ec184ad1d14b0d`，包版本为 0.4.2，搭配 `@deck.gl/layers` 9.3.0。测试使用同一组唯一原始 arc，保持相同的线宽、颜色、DPR 和 4×MSAA，不截取批次；每帧强制 redraw，并检查原生实例化调用与非空像素。参考库仅用于测试，不修改参考仓库或增加生产依赖。

| 文件 | GeoArrow 全范围 | emap 全范围 | GeoArrow 远景 | emap 远景 |
|---|---:|---:|---:|---:|
| big.geojson | 3.51 | 9.84 | 1.07 | 7.06 |
| lucc.geojson | 19.36 | 57.13 | 5.11 | 42.85 |
| building.geojson | 41.38 | 59.99 | 7.55 | 59.99 |

GeoArrow 在近景下仍提交整份数据，而 emap 会做空间裁剪，因此不把近景作为同等工作量的加速比较。上述结果仅代表本机、本数据和本次样式下的表现，其他数据与样式需按相同方法复测。

## 后续诊断与方案对照

补充实验保持了完整的原始几何和实例提交：`big` 在固定完整范围下约 10.3 FPS，临时关闭光栅化后仍约 11.6 FPS；远景约 6.7–7.4 FPS，关闭光栅化约 10.4 FPS。该实验不显示地图，仅用于定位瓶颈，其计时数据支持后续继续分析顶点与图元前端开销并单独评估颜色混合。

我们另外测试了四顶点紧凑胶囊方案，结果 `big` 完整范围仅约 7.50 FPS、远景 2.38 FPS，LUCC 远景 21.82 FPS，反而比保留的连接包络更慢，因此已经撤回，未作为默认实现。

后续对 `big` 的优化仍须保留几何完整性，考虑复用顶点与连接计算或更换图元组织算法；本轮未恢复化简，也没有用缓存旧画面冒充全几何重绘。相关发现和复现步骤只记录在本地，未创建外部 issue。

## 验证

- 82 项单元与回归测试以及类型、公共类型契约、示例类型、架构和测试布局检查全部通过。全套浏览器回归 19 项通过，涵盖五份真实文件的 WebGL2 原始编辑回归，以及两个 API 下的点、线像素和点 LOD 生命周期。
- 另行运行的 WebGPU 编辑 6 项测试通过；五份真实数据均完成了原始选择、移动、Esc 取消、撤销与重做、Worker 补丁及资源释放验证。
- 线像素对照包含 2 个 API、3 种 DPR 和 15 个场景，共 90 组，逐通道差异均为 0，覆盖反向路径、重叠、颜色顺序、点面半透明插入、虚线、0.2、0.6、1.2 和 8 px 线宽，以及近景、极远景和非等比或翻转视图。功能测试使用 LUCC 的原始 48 条 arc 子集，不以该子集作为性能依据，也与旧解析 AA 的像素不完全一致。
- 主性能测试的 15 个文件、后端和模式组合以及 45 个视图全部完成，原文件 SHA-256 未变。完整范围和远景核对了全部原始非零线段；emap 暖重绘的新几何上传为 0，没有缺失块或化简省略，实际出图且未捕获页面或 GPU 错误。资源释放后跟踪的几何 Buffer 和数据 Worker 数量均归零，但这不等同于对浏览器或驱动总峰值内存的完整审计。
- 生产构建与 `docs:verify` 全部通过。

## 手动测试与复现

刷新 `/mapseekai/emap/examples/luma-benchmark/?gpu=webgl`，将线绘制模式选为“MSAA 路径优化”。选择“旧版解析描边”可作性能对照，选择“MSAA 同几何对照”用于验证覆盖优化，GPU API 可切换至 WebGPU。诊断模式选“全部”可查看完整场景，选“仅描边”则与表格口径一致；顶点编辑示例也有同一组线模式控件。

```bash
cd /Users/zhang/code/emap
pnpm examples:build
pnpm benchmark:luma:lines --data-dir "/Users/zhang/Desktop/测试数据" --gpu webgl --frames 20 --modes legacy,auto --output test-results/luma-lines-local/webgl
pnpm benchmark:luma:lines --data-dir "/Users/zhang/Desktop/测试数据" --gpu webgpu --frames 20 --modes legacy,auto --output test-results/luma-lines-local/webgpu
# 可选本地 GeoArrow 对照，仅测试打包
pnpm benchmark:luma:lines --data-dir "/Users/zhang/Desktop/测试数据" --gpu webgl --frames 20 --modes auto,reference --reference-dir /Users/zhang/code/emap-reference/deck.gl-geoarrow
```

命令应串行执行。脚本使用独立的 loopback 4194 服务并在结束后关闭，不会停止或重启用户的 4187 服务；全套 Playwright 则使用独立的 4193 服务。本轮原始 JSON、截图及摘要保存在 `test-results/luma-lines-continued/`，早期阶段的结果保留在 `test-results/luma-line-optimization/`，前者才对应本报告的最终候选代码。当前路径着色器的 SHA-256 为 `f26635bb7e65cee42f274dc0833dce676d88580b3f7158a870d0b107d83744e0`。

实现代码位于 `src/integrations/luma/path-shaders.ts`、`path-pipeline.ts` 和 `gpu-renderer.ts`，参考了本地 GeoArrow 的 `layers/path-layer.ts` 以及 deck.gl PathLayer 官方文档。本轮修改保留在本地 `luma集成` 工作区中，未提交、未推送、未发布，也未切换默认 emap 渲染器。
