# 候选 C　先验证协议，再一次切换三后端

本案在两个实施阶段中完成替换，以明确的失败语义和整体切换为重点。[最终实施计划与取舍](../README.md#三份候选与选择依据)

目标是在 `7ca6683f61e7048ba08574a271b1a9954478105c` 上替换全部原生文字来源。WebGL2、WebGPU、Canvas2D 使用同一套远程码点、度量和位图。点线面定位、碰撞、图层归属、地图交互与图片图标保持现有职责。

选择一个轻量 PBF 适配层，复用 `LabelManager` 和 luma 绘制器。按 Laziness Protocol 删除本地字体生成。按 Migrate Callers Then Delete Legacy APIs 同批迁移调用方并删除旧接口。交付顺序为 P1 → P2，P1 从当前主干开始，P2 基于 P1。P2 完成整体切换，不提供后端开关。

## P1　建立可验证的 PBF 数据路径

- [ ] 新增 `src/integrations/glyphs/{source,pbf}.ts` 及同名测试。将锁文件已有的 `pbf@5.1.2` 声明为直接依赖，解析固定 glyph schema。不导入 MapLibre 私有模块。模型只有码点、单通道字节及 `width/height/left/top/advance`。
- [ ] 请求键为版本化模板 URL、完整有序 font stack、256 码点分段。用 `for…of` 与 `codePointAt(0)` 遍历，分段起点为 `floor(cp/256)*256`。以逗号连接字体名称并编码为一个路径参数，替换 `{fontstack}`、`{range}`。
- [ ] 在响应边界检查 HTTP 状态、流式字节上限、PBF 边界、重复或越段 ID、有限整数度量、位图长度。普通位图尺寸为 `(width+6)×(height+6)`。空白字保留 advance，不生成四边形。提议每段 1 MiB、最多 256 字形、单边 256 px，解析超限失败，不截断继续。
- [ ] 每地图最多四个并发请求，合并重复请求，解码缓存限制 32 MiB。成功但缺码点可负缓存。网络失败释放 Promise，后续布局按有上限退避重试。消费者取消不伤害同段其他请求。最后一个消费者离开后取消抓取。dispose 取消全部请求，过期结果不得写回。
- [ ] 用获准分发的 NotoCJK 小型 PBF fixture 验证“上海 A1”恰好命中 `0-255`、`19968-20223`、`27904-28159`，再验证补充平面、空白字、损坏数据、失败重试与取消。官方测试素材仅供测试，不能成为默认生产端点。

## P2　同步切换配置、排版和三个后端

- [ ] 在 `MapOptions` 增加可选 `glyphs: { url: string; fontStack: readonly string[] }`。相对模板按 `document.baseURI` 解析，生产使用宿主提供的 HTTP(S)/CORS 地址。无原生文字时可省略。启用文字但未配置时在提交图层前报错，保留原状态。原生配置不继承 MapLibre 底图样式。
- [ ] `symbol.layout['text-font']` 接受有序字体数组，完整透传服务端。`LabelOptions` 改用 `fontStack`，缺省取地图配置。删除 `fontUrl/fontFamily/fontWeight/fontStyle` 及内置字体名称猜测。粗体、斜体通过服务端精确字体名称表达。同步校验、克隆、兼容视图、类型契约、示例和迁移说明。旧配置明确报错。
- [ ] 在 `engine/rendering/labels` 建立码点排版，先取 PBF 度量，再计算宽高与避让，最后安装已接纳字形。保留四行、256 码点与现有候选预算。以 24 px/em 归一化，正确扣除每边 3 px 位图边界。保留 `bidi-js` 的方向重排。不将 HarfBuzz 内部 ID 当作 PBF ID。首版支持独立码点排版，需连字或上下文定位的复杂字群及 emoji 序列整条跳过并报告，不伪称与旧 HarfBuzz 等价。单码点缺失同样跳过整条，其他注记和底图继续。
- [ ] 新增统一 `SdfLabelAtlas`，在 workspace 的标注组装处注入所有后端，移除 `LumaPainter.createLabelAtlas()` 的独占入口及 `document.fonts` 监听。沿用 4 张 1024² 图集、页 generation、增量更新和布局过期保护。单通道 CPU/GPU 图集分别计费。
- [ ] 将 `MsdfTextRenderer` 改为 SDF 绘制器，删除 RGB 中值、轮廓路径、位图回退与双管线分流。GLSL/WGSL 都从单通道取样，使用远程 SDF 的边线 0.75、距离尺度 8，保持填充/描边顺序与透明度。检查 WebGPU 单通道上传行对齐。保留设备丢失后的重建和资源销毁。
- [ ] Canvas2D 从同一 SDF 字节按实际字号、DPR 双线性采样并计算覆盖率，缓存有界 RGBA 蒙版后 `drawImage`。不得使用 `fillText/measureText/Path2D` 获取原生字形。导航继续复用已排版帧。描边超出 PBF 的有效边界时明确拒绝，具体阈值由 P1 fixture 校准并写入共同校验，不能沿用旧 12 px 上限后静默裁切。
- [ ] 删除 `integrations/msdf`、MSDF Worker、Tasklane 的 msdf 池与选项、HarfBuzz/msdfgen、旧字体打包器、字体/WASM/`.msdf` 产物及专属依赖补丁。清理 `package.json` 的 bin/exports/files/build，Rollup、构建检查、基准、示例字体 UI、文档和旧测试。保留其他 Worker、MapLibre 底图字体及图片图标路径。

## 验收与取舍

按 Sequence Work into Verifiable Units，P1 先通过协议与生命周期测试，P2 再验证整条路径。覆盖三后端中文/拉丁文、RTL、缺字、断网、切图层、连续导航、dispose、图集回收和 GPU 恢复。使用同一 PBF、数据、视口与 DPR 1/2/3 比较像素、布局边界和请求日志。断言没有旧字体/WASM请求，也没有本机文字调用。通过 ego 实际观察三后端，未执行不得标记通过。

执行受影响 Vitest 与 `pnpm run typecheck`、`typecheck:contracts`、`test-layout:check`、`architecture:check`、`api:check-surface`、`examples:verify`、`bundle:smoke`。实际浏览器用已有 `test:luma` 场景补充。对照切换前同机基线记录首字可见时间、重复视图请求数、稳态提交时间和 CPU/GPU 字节。暖缓存新增请求必须为零，缓存不得超预算。超出基线的性能变化单独报告，不预先宣称提升。

拒绝完整嵌入 MapLibre 渲染器，因为它会改动现有注记和交互归属。拒绝直接使用其 `GlyphManager`，因为 6.8.0 源码在下载失败时仍会调用本地 `_drawGlyph`。拒绝保留 MSDF/浏览器回退，因为会破坏唯一字形来源。主线程只做有界 PBF 解码和分批排版，先删除生成 Worker。只有实际卡顿证据才新增 Worker。

核对依据包括 `map-options.ts:12`、`symbol.ts:189`、`labels/manager.ts:410,700`、`labels/text-types.ts`、`luma/painter.ts:378`、`tasklane/runtime.ts`、当前 package scripts，以及 MapLibre 6.8.0 的 `parse_glyph_pbf.ts`、`glyph_manager.ts:215` 和 `shaders/glsl/symbol_sdf.fragment.glsl`。[glyphs 协议](https://maplibre.org/maplibre-style-spec/glyphs/)与[text-font 契约](https://maplibre.org/maplibre-style-spec/layers/#text-font)是公开接口依据。

本次仅规划，未执行实现、浏览器或性能验收。风险是字体配置的破坏性迁移、在线服务可用性、复杂文字覆盖下降及 SDF 大字号/描边质量。它们必须在迁移说明和验收结果中显式呈现。
