# 候选 A　MapLibre 字符串接口与渐进绘制

本案保留单元素字体别名，并把公共接口和分片就绪顺序放在首位。[最终实施计划与取舍](../README.md#三份候选与选择依据)

基线 `7ca6683`。每个地图实例共享一份 PBF 请求与度量缓存。图层标注和测量读数都从中取字。`BoundLabelManager` 继续决定点、线、面上的位置、优先级与碰撞。实施顺序为 1 → 2 → 3 → 4，切换和清理作为同一次破坏性版本变更交付。

## 1. 固定字体协议和字形样本

- [ ] 在 `map-options.ts` 设计 `glyphs?: string` 和 `defaultFontStack?: readonly string[]`。宿主提供固定源的绝对 HTTP(S) 模板，含 `{fontstack}` 和 `{range}`。逐个编码字体名后用逗号连接，保留查询参数。支持跨域 CORS 和同源静态文件。无模板时地图仍可创建，首次请求文字时通过地图 `error` 报告一次，几何照常绘制。[glyphs 规范](https://maplibre.org/maplibre-style-spec/glyphs/)
- [ ] `symbol.ts`、`label.ts`、`symbol-compat.ts` 统一保存有序字体栈。图层 `text-font` 或 `label.fontStack` 优先，其次地图默认栈，最后使用规范的 `Open Sans Regular,Arial Unicode MS Regular`。整栈向服务端请求一次。旧 `fontFamily` 只映射为单元素服务端字体名。旧轮廓 URL、字重和斜体选项提示迁移到具体字面，如 `Family Bold`。覆盖 `addLayer`、两种 setter、读回及类型契约。[text-font 规范](https://maplibre.org/maplibre-style-spec/layers/#text-font)
- [ ] 以具备再分发许可的 NotoCJK 三段作为本地 HTTP 测试材料，记录来源及许可。保存同一视图下旧版首屏、热帧提交时间和纹理字节作为比较基线。示例端点由示例配置，库不内置生产主机。

## 2. 先验证解码与排版

- [ ] 在 `src/integrations/` 加入范围读取器，将锁文件已有的 `pbf@5.1.2` 声明为直接依赖。按 Unicode 标量遍历，区间起点为 `Math.floor(cp / 256) * 256`，终点加 255。以模板、完整字体栈和区间去重。校验响应字节上限、区间内唯一 ID、尺寸、带符号 `left/top`、`advance` 和位图长度。有墨迹的字形为单通道 `(width+6)×(height+6)`，空格仅推进。截断、越界、255/256 与非 BMP 单独测试。
- [ ] 在 `engine/rendering/labels` 生成共享的带位置字形序列。按 `fontSize/24` 缩放，用 `advance` 推进、`left` 定横坐标。以 6.8.0 水平排版的 `y-17-top` 校准基线，再加位图边框，碰撞按逻辑推进和墨迹计算。实读 NotoCJK 的 `A` 为 14×17、`top=-11`、`advance=13`、位图 460 字节，空格为零尺寸、`advance=5`。用两者锁定测试预期。保留四行上限及双向顺序。组合、阿拉伯连写、ZWJ 各设用例，第一版跳过无法正确排版的整条文字并计数。

## 3. 一次接通三个后端及覆盖层

- [ ] `provider.renderer` 让主 Painter 与覆盖层借用同一地图缓存。`manager.ts` 分批登记需求，已就绪的标签先测量和避让，碰撞胜出的字形才进 GPU 图集。待加载标签不占位。区间返回后合并到下一帧，再按全体优先级排版。保留 2 万候选、2 千显示及 65,536 字形上限。移除 `document.fonts` 及默认位图 atlas。测量的线和顶点先画，数字、单位和背景等字形就绪后只刷新覆盖层。检查移动指针、退出测量、销毁时的迟到结果。
- [ ] WebGL2 的 GLSL 与 WebGPU 的 WGSL 共用实例顺序、R8 图集与增量上传。采 `.r`，填充边线 `0.75`，距离尺度 `8`，按实际字号、DPR 计算抗锯齿和描边。图集独立留 1 像素采样隔离。Canvas2D 按相同参数双线性采样 SDF，在目标分辨率生成着色位图，以 `drawImage` 旋转、合成。缓存键含字体、码点、字号、DPR、颜色和描边。替换 `drawCanvasLabels` 的 `Path2D` 和 `drawMeasurementOverlay` 的 `fillText`。验证透明填充下的空心光晕，样式校验提示并拒绝超过字号四分之一的旧描边。
- [ ] 初始预算为每图 4 个并发、HTTP 解压后每段 4 MiB、范围缓存 16 MiB、着色缓存 8 MiB、4 张 1024² 图集。流式计数后再分配。相同区间共享在途请求，最后一个订阅者退出才中止。成功范围内缺字按缓存寿命记住。404、坏包、断网按区间去重报告，瞬时失败有限退避重试。按视图及页代际丢弃迟到结果，导航固定在用页。设备恢复从 CPU 页重传，地图销毁取消请求并释放纹理、缓冲、位图。

## 4. 删除旧链，验收可见结果

- [ ] 清理 `integrations/msdf`、旧 GPU 双渲染分支、Tasklane 的 `msdf` 池、`msdfWorkerUrl`/`msdfGlyphPackUrl`、Worker 和 glyph-pack CLI、WASM 补丁、Noto WOFF 与 `.msdf` 示例分片。同步 npm 导出/文件清单、锁文件、打包脚本、能力 schema、文档与示例。保留排版仍用的 `bidi-js`、图标和独立 MapLibre 底图能力。
- [ ] 扩展 `luma-labels`、`luma-symbols` 和测量回归。在三后端用同一字库绘制“上海 A1”，冷态三段 `0-255`、`19968-20223`、`27904-28159` 各取一次，热态新增请求为零。在 DPR 1/2 和分数 DPR 比对字面、基线、光晕与旋转，验证快速导航、删除图层、坏段与慢段互不拖累。测量 `m²` 也要在禁止 `fillText` 后可见。记录首屏和热帧差异。MapLibre 6.8.0 的上游观测只作参照，eMAP 以实施后的浏览器截图、网络记录及计数验收。
- [ ] 运行定向 Vitest、`pnpm run capabilities:check`、`architecture:check`、`examples:verify`、`bundle:smoke` 及 `pnpm pack --dry-run`，检查发布包旧资产为零。既有浏览器回归归项目测试套件。人工驱动检查用 `ego-browser`。

直接接入整套 MapLibre 会引入第二套投影、碰撞和绘制生命周期。继续改写旧 MSDF Worker 又要保留字体内部 ID 与 Unicode 的映射，并依赖服务端 PBF 未提供的轮廓。两条路线都增加了这个迁移无需承担的状态。
