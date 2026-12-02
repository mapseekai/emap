# 候选 B　地图级字形库与三后端共享排版

本案把字形库交给地图渲染服务持有，并建议使用包含地址与默认栈的配置对象。[最终实施计划与取舍](../README.md#三份候选与选择依据)

在 `7ca6683f` 上，把原生图层注记和地图内测量文字切到唯一的在线 PBF 字源。由 `CanvasRenderService` 按地图实例持有字形库，图层和测量共享请求及排版规则。复用 eMAP 的点线面锚点、避让、优先级、FastNAV、测量几何和图标绘制。实施顺序为 A → B → C。A 可独立验收，三个阶段按同一破坏性迁移发布。

## A. URL、PBF 与请求生命周期

- 在 `src/integrations/glyphs/` 建独立读取器，直接声明锁文件已有的 `pbf@5.1.2` 依赖。模板含 `{fontstack}` 和 `{range}`，相对路径按容器文档的 `baseURI` 解析。允许同源或满足 CORS 的 HTTP(S)，默认省略凭据。字体栈按顺序逐项转义后逗号连接，交给字库端点合成。按 Unicode 标量查字，区间起点为 `Math.floor(cp/256)*256`，支持补充平面。
- 解析 `id, bitmap, width, height, left, top, advance`，其中 `left/top` 有符号。用实际流读取上限、区间内至多 256 个唯一 id、数值范围和位图长度验收整批。有像素时长度为 `(width+6)*(height+6)`。本地官方 NotoCJK 样本实测空格无位图、步进 5，`A` 的 top 为 −11。空格只排版。测试用固定 PBF，示例经配置提供端点。[MapLibre glyphs](https://maplibre.org/maplibre-style-spec/glyphs/)
- 以模板解析后的 URL 合并在途请求，建议起始限制 4 个并行、每响应 1 MiB、解码缓存 8 MiB，另限制缓存项数。成功区间可判定缺字，404 短期缓存，网络及 5xx 有限退避后为仍有效的请求排一次刷新。区分缺字、配置错误及请求错误，合并报告并隐去 URL 参数。取消消费者时只在无人等待时终止请求。地图销毁时取消队列、清缓存。现有工作区错误事件负责报告，其他区间和地图照常出帧。

## B. 公共配置、统一排版与绘制

- 在 `map-options.ts` 加 `glyphs?: { urlTemplate: string; defaultFontStack: readonly string[] }`，缺省时地图可用，首次要绘制原生文字时报告一次配置缺失。初始化字库时验证模板和默认字体栈，避免无效配置进入请求队列。更新 `label.ts`、`symbol.ts`、`symbol-compat.ts`，让 `symbol.layout['text-font']` 和 `LabelOptions.fontStack` 都接收有序栈。移除 `fontUrl/fontFamily/fontWeight/fontStyle`，粗体、斜体直接用端点提供的字体名。原生配置与 `mapLibre` 分开。[MapLibre text-font](https://maplibre.org/maplibre-style-spec/layers/#text-font)
- 由 `render-plugin.ts` 向 `render.ts` 注入配置，主 Canvas 和 GPU 统一构造 `BoundLabelManager`，移除 Painter 专属的图集选择和旧字包首帧预热。布局任务在候选筛选后、避让前批量请求字形，用 24 px/em、带符号 bearing、advance、换行及墨迹范围计算字形四边形和碰撞盒。整条缺字则跳过该条。保留 `bidi-js` 作视觉顺序，按完整标量移动。PBF 不具备 HarfBuzz 的上下文连字、复杂组合和多色 emoji 能力。利用请求世代阻止过期图层或测量结果提交。测量请求走现有覆盖层调度，字形到达仅重画覆盖层。测量文字仍使用原坐标和背板。默认栈须覆盖数字和测量单位，包括 `m²`。
- 改 `labels/text-types.ts`、`labels/manager.ts`、`canvas-painter.ts`、`luma/gpu-renderer.ts` 与 `luma/msdf-text-renderer.ts`。WebGL2 和 WebGPU 分别用 GLSL、WGSL 执行同一 SDF 规则。采用 `r8unorm`、线性采样和一像素图集隔离带，按字节修改上传步长。沿用四边形实例、纹理版本、回收和混合次序。采样边线 0.75、距离常数 8，按字号及 DPR 抗锯齿，初始把 halo 限在每边 3 个源像素对应的 CSS 宽度，并用粗描边样本核对。Canvas2D 对同一四边形距离值做双线性采样，生成带 halo 和填色的 RGBA 位图缓存，用 `drawImage` 处理旋转与缩放。按文字、字体栈、样式和 DPR 限额缓存，沿用 4 张 1024×1024 GPU 页的起始预算。删掉浏览器字体测量和绘制。当前帧及导航快照锁定图集页，淘汰校验世代，WebGPU 设备恢复从 CPU 页重建。

## C. 收尾与验收

- 删除旧 MSDF 集成、GPU 回退位图分支、Tasklane 的 MSDF 池、Worker/WASM、Fontsource、HarfBuzz、msdfgen 及补丁。清掉构建脚本、`emap-glyph-pack`、包导出、示例旧分片与控件、旧诊断。迁移示例资产脚本时保留几何 Worker。同步能力 schema、公开类型、双语 README、部署说明和迁移条目。
- A 用 Vitest 验收多字体编码、空格、补充平面、损坏/超限 PBF、去重、分区失败、退避和取消。B 在 `map-renderers.spec.mjs` 和 `luma-labels.spec.mjs` 经本地 HTTP fixture 断言三个后端都显示“上海 A1”，每个区间各一次。测试同栈面积单位、点线面、旋转、高 DPR、字号、透明描边、404、首次加载、导航及销毁。无配置和缺字时继续显示测量几何与地图，浏览器字体文件请求和旧 Worker 数为零。以 `7ca6683f` 同密度场景作基线，记录热缓存帧耗时 p95、纹理上传与缓存内存，重复平移期间同一范围请求数为零。C 运行 `pnpm run architecture:check`、`capabilities:check`、`typecheck:contracts`、`examples:verify`、`test:run`、`test:bundle`、`bundle:smoke`、`test:luma` 与 `pnpm pack --dry-run`，检查包和示例构建产物。

## 取舍

直接用 MapLibre 内部 GlyphManager 会引入版本耦合及其本地字体回退。全后端复用 CPU 位图会增加高 DPR 纹理流量，并降低导航缩放复用率。选独立 PBF 读取器和统一排版，GPU 直接绘制 SDF，Canvas2D 复用同一数据生成位图。以上为设计，像素、耗时和生产端点仍需实施后验证。
