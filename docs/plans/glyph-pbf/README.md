# eMAP 原生文字改用 MapLibre 在线字形 PBF

> 本文记录 2026 年 12 月的设计与验收，源码链接指向当时合入的版本。以下 `Emap.create` 示例适用于旧版。新项目请按[符号与注记指南](../../symbols-and-labels.md)为地图安装 `createGlyphPlugin`，并参阅[接入指南](../../integration.md)。

选用方案 B 的地图级字形缓存和共享排版，采用方案 A 的 `glyphs` 字符串接口、渐进加载和基线样本，补入方案 C 的复杂文字处理规则。WebGL2、WebGPU、Canvas2D 的图层标注与测量读数都从同一在线服务按 Unicode 码点取字。MSDF 随此次破坏性变更退出发布包。

方案 B 已于 2026-12-02 获确认，并在 `7ca6683f` 的本地工作区完成重写。发布前检查列在 P4。[三份候选与选择依据](#三份候选与选择依据)

## 使用方式

原生地图的 `glyphs` 与 MapLibre 样式根级的同名字段接受同一个 URL 模板。`symbol.layout['text-font']` 是有序的服务端字体名称数组。下面使用 Bright 样式实际发布的地址和字体。[MapLibre 字形规范](https://maplibre.org/maplibre-style-spec/glyphs/) · [Bright 样式](https://tiles.openfreemap.org/styles/bright)

```ts
const map = await Emap.create({
  container: 'map',
  glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
  defaultFontStack: ['Noto Sans Regular'],
});

// places 是已加入地图的点图层。
map.setLayerSymbol('places', {
  layout: {
    'text-field': ['get', 'name'],
    'text-font': ['Noto Sans Regular'],
    'text-size': 16,
  },
});
```

| 情况 | 原生标注与测量文字的行为 |
| --- | --- |
| 独立使用 eMAP | 读取地图的 `glyphs`。示例使用公开服务，应用可换成自己的 HTTP(S) 端点。 |
| 启用 MapLibre 底图或样式叠加层 | 成功提交的合成样式含 `glyphs` 时，采用该值。样式切换成功后整体切换字库，失败时沿用上一个已提交来源。样式撤下或没有 `glyphs` 时恢复地图配置。 |
| 两处都没有地址 | 几何和编辑工具正常绘制。首次确实需要文字时报告一次配置缺失，跳过文字。 |
| 选择字体 | 图层的 `text-font` 或 `LabelOptions.fontStack` 优先，然后取地图 `defaultFontStack`。两者都省略时采用 MapLibre 规范默认栈 `['Open Sans Regular', 'Arial Unicode MS Regular']`。测量读数使用地图默认栈。 |

地图级默认栈有实际用途。Bright 的 `Noto Sans Regular` 端点返回了“上”“海”、空格、数字和面积单位 `²` 的字形；同一服务对规范默认组合栈的 `0-255.pbf` 返回了 404。字体名称、粗体和斜体应与服务发布的字面一致。[Bright 样式](https://tiles.openfreemap.org/styles/bright) · [MapLibre 的 text-font](https://maplibre.org/maplibre-style-spec/layers/#text-font)

## P1　验证在线协议与真实字形

- [x] 从集成基线开始。在 `src/integrations/glyphs/` 增加范围读取器及同名单测，将锁文件已有的 `pbf` 声明为直接依赖。MapLibre GL JS 6.8.0 的 `GlyphManager` 在分片请求失败时会尝试从本机字体绘字。eMAP 的读取器直接报告该分片的失败，错误处理见 P2。集成测试通过本地 HTTP 服务提供来源、许可和版本明确的真实 PBF。公网样例用于人工联调，日常测试读取固定样本。[上游 GlyphManager](https://raw.githubusercontent.com/maplibre/maplibre-gl-js/v6.8.0/src/render/glyph_manager.ts)
- [x] 接受含 `{fontstack}`、`{range}` 的绝对 HTTP(S) 模板。导入样式已有相对地址时，复用现有样式资源解析，以样式实际响应 URL 为基准。字体名按顺序组成逗号分隔的单个栈，保留空格编码、逗号分隔符和原查询参数。相同栈只请求一个服务端组合结果。继承样式时沿用其 `transformRequest(url, 'Glyphs')` 对地址、头部及凭据的处理，诊断信息隐去查询串和凭据。[已有的样式 URL 解析](https://github.com/mapseekai/emap/blob/7f8ef05f29786fe2d4d615b18ad97fc449ca305d/src/integrations/maplibre/maplibre-overlay-style.ts) · [上游请求实现](https://raw.githubusercontent.com/maplibre/maplibre-gl-js/v6.8.0/src/render/glyph_manager.ts)
- [x] 按 Unicode 标量迭代，分片起点为 `Math.floor(codePoint / 256) * 256`，终点为起点加 255。换行只影响排版。孤立代理项按无效输入处理。覆盖 255/256 边界和 U+1F600 的 `128512-128767`，一个补充平面字符只查一次。
- [x] 读取 `id/bitmap/width/height/left/top/advance`，保留带符号的 bearing。非空字形的单通道字节数为 `(width + 6) × (height + 6)`。零面积空格允许省略 bitmap，照计 advance。检查实际响应字节数、记录及尺寸上限、区间和必需字段后安装整段。兼容合法的重复 fontstack 消息和未知字段。按 MapLibre 解析顺序归并码点，不要求包内字体名与 URL 中的别名相同。[官方 glyphs.proto](https://github.com/maplibre/maplibre-native/blob/b1232a79ddb6ce73eb022034cd69ed6ea1989397/misc/proto/glyphs.proto) · [上游解析器](https://raw.githubusercontent.com/maplibre/maplibre-gl-js/main/src/style/parse_glyph_pbf.ts)
- [x] 验收读取器。用固定 NotoCJK 与 MapLibre 解码器逐字对照。该样本的 `A` 主体为 14×17，`top = -11`、`advance = 13`、位图为 460 字节；空格无墨迹，`advance = 5`。另用 HTTP 记录确认“上海 A1”冷态恰好请求 `0-255`、`19968-20223`、`27904-28159` 各一次。损坏或超限包产生明确错误。记录切换前同机、同视图的首个完整标注帧、热帧和纹理占用，供 P3 对照。[固定样本出处](https://github.com/maplibre/maplibre-gl-js/tree/ce9df9c9127901d34cbd74b0ea62460fd8d7104b/test/integration/assets/glyphs/NotoCJK)

## P2　共享加载、排版和生命周期

- [x] 依赖 P1。在地图渲染服务持有一份范围缓存，主画面和编辑覆盖层借用。服务生命周期独立于某个图层或图集。将有序字体栈接到添加、更新、读回和兼容标注视图；复制数组以隔离调用方后续修改。可选 MapLibre 插件仅在有效样式**提交**时传入解析后的字库来源。原生引擎无需加载 MapLibre 渲染器，也无需重复下载样式 JSON。[渲染服务](https://github.com/mapseekai/emap/blob/7f8ef05f29786fe2d4d615b18ad97fc449ca305d/src/engine/providers/workspace/render.ts) · [样式提交位置](https://github.com/mapseekai/emap/blob/7f8ef05f29786fe2d4d615b18ad97fc449ca305d/src/integrations/maplibre/maplibre-service-manager.ts) · [现有字体转换](https://github.com/mapseekai/emap/blob/7f8ef05f29786fe2d4d615b18ad97fc449ca305d/src/engine/map/symbol.ts)
- [x] 以有效端点、完整字体栈和分片作为共享键。每图先采用 4 个并行请求、每段解压后 4 MiB、解码缓存 16 MiB 作为内部初值；在读取响应流时计数。另限队列与缓存条目数。成功分片中未列出的码点按缓存寿命记缺字；404 限时记录为分片不可用；断网、429、5xx 可有限退避重试。最后一个等待方离开才取消共享请求。换源失效旧世代、清除相关字形和已绘帧，销毁后迟到结果不得写回或触发重绘。
- [x] 依据 `fontSize / 24`、`advance` 和带符号的 `left/top` 生成一份带位置的字形序列。区分行基线、位图的 3 纹素边框、可见墨迹和逻辑行宽。上游水平布局中的 `-17` 是行坐标与对齐计算的一部分，用真实位置校准，避免对所有后端额外平移一次。碰撞与绘制使用同一套度量，保留当前点线面位置、旋转、换行、优先级和容量限制。[标注管理器](https://github.com/mapseekai/emap/blob/7f8ef05f29786fe2d4d615b18ad97fc449ca305d/src/engine/rendering/labels/manager.ts) · [MapLibre 排版](https://github.com/maplibre/maplibre-gl-js/blob/main/src/symbol/shaping.ts)
- [x] 候选分批登记需求，已有字形先参与避让和绘制。慢分片不阻塞其他栈及测量几何。到达后把失效合并至下一帧，同一视图按完整优先级重新布局，使高优先级迟到标注可以替换临时结果。只有入选字形占用 GPU 图集。测量结果就绪时仅安排覆盖层重绘，退出测量或更新读数后忽略旧结果。
- [x] 逐码点查找覆盖常见中文、拉丁文、数字和标点。`ffi` 查 `f/f/i`，空格只推进。保留可独立工作的双向排序并保护代理对。缺字或要求上下文塑形、而一期无法正确表现的组合标记、阿拉伯连写及 ZWJ 序列，跳过整条标注并计入缺字或不支持排版的诊断。普通单码点 emoji 仅在该 PBF 有字形时单色显示。三后端用相同规则。
- [x] 验收真假并发。两层共用同段时取消其中一层，另一层仍出字；延迟一个中文分片，已有标注先出帧，最终位置与一次到齐时一致。切换 A→B 并让 A 最晚返回，画面只出现 B。热缓存重复视图的新增请求数为零，取消或销毁后的新增提交数为零。

## P3　三种后端与测量覆盖层一次切换

- [x] 依赖 P2。WebGL2 和 WebGPU 沿用字形四边形及已有实例批次。图集使用线性 `r8unorm`，GLSL/WGSL 读取红通道，轮廓阈值为 0.75、距离尺度为 8。使用字号和 DPR 计算抗锯齿、填充、描边及混合。3 纹素字形边框之外再留 1 纹素图集隔离带。按 R8 字节步长更新整图与脏矩形，覆盖奇数宽度、非零偏移和各后端行对齐。[当前 GPU 绘制入口](https://github.com/mapseekai/emap/blob/7f8ef05f29786fe2d4d615b18ad97fc449ca305d/src/integrations/luma/gpu-renderer.ts) · [上游 SDF 着色器](https://raw.githubusercontent.com/maplibre/maplibre-gl-js/main/src/shaders/glsl/symbol_sdf.fragment.glsl)
- [x] 图集沿用最多 4 张 1024×1024 页、版本和页世代。当前帧和 FastNAV 持有的页不得提前复用。设备重建后由 CPU 页重传；移除地图释放自己持有的纹理、缓冲、位图和监听器。分别记录范围缓存、CPU 图集、GPU 纹理及 Canvas 着色缓存。
- [x] Canvas2D 以同一字形位置、目标字号和 DPR 对 SDF 做双线性采样，先生成带填充与描边的覆盖率位图，再 `drawImage`。缓存键包含字库世代、字形或文字、有效字号、DPR、颜色及描边，着色缓存初值 8 MiB。点线面标注和测量数值都走此路。测量线、顶点和背景位置沿用当前绘制；文本尺寸来自 PBF。同步移除原生绘字路径上的 `measureText/fillText/strokeText`、字体轮廓 `Path2D` 和 `document.fonts`。DOM 控件、图片图标及第三方底图仍由各自组件绘制。[Canvas 标注及测量入口](https://github.com/mapseekai/emap/blob/7f8ef05f29786fe2d4d615b18ad97fc449ca305d/src/engine/rendering/canvas-painter.ts) · [编辑覆盖层](https://github.com/mapseekai/emap/blob/7f8ef05f29786fe2d4d615b18ad97fc449ca305d/src/engine/rendering/edit-overlay-renderer.ts)
- [x] 以 MapLibre 的字号四分之一作为样式声明上限。超出时，添加或更新样式返回明确错误并保留之前的有效状态。用 14 px 文字配 1、1.75、3.5 px 描边检查有限边框、透明填充和边缘裁切，同字号配 12 px 描边应触发校验。上限内的实际画面以同 PBF、同字号的 MapLibre 参考图校准。[描边规范](https://maplibre.org/maplibre-style-spec/layers/#text-halo-width)
- [x] 迁移现有标注和渲染器浏览器用例，并用 `ego-browser` 实看三个后端。固定字库、视图、字号、DPR 1/1.5/2、缩放和过滤，验证“上海 A1”、空格、两行、斜向线名、测量 `m²` 与 `km²`。地名可读，基线与逻辑边界对齐，透明填充下光晕可见；单后端不能悄悄走系统字体。用请求记录和像素同时验收。测试中的 MapLibre 对照关闭 `localIdeographFontFamily`，使用仅声明 PBF 的样式。[标注浏览器用例](https://github.com/mapseekai/emap/blob/7f8ef05f29786fe2d4d615b18ad97fc449ca305d/test/browser/luma-labels.spec.mjs) · [渲染器用例](https://github.com/mapseekai/emap/blob/7f8ef05f29786fe2d4d615b18ad97fc449ca305d/test/browser/map-renderers.spec.mjs)
- [x] 比较同机冷缓存的首个完整标注帧和热缓存下的 CPU 提交 p95、GPU 异步时间及分项字节数。固定场景反复平移时新增字形下载和未变图集重复上传均为零；两轮独立重复后热帧 p95 仍比 P1 基线高 15% 以上，先定位回归。15% 是提议的调查阈值，GPU 计时不可用时单列。P3 画面供维护者核对后再进入发布清理。

## P4　移除旧实现并核对发布物

- [x] 依赖 P3。移除 `msdfWorkerUrl`、`msdfGlyphPackUrl`、轮廓 `fontUrl`、旧 `fontFamily/fontWeight/fontStyle`、MSDF 诊断、专属 Worker 池、构建脚本、`emap-glyph-pack` 命令、WASM、补丁、字体子集和示例 `.msdf` 分片。字重和斜体改用服务端已发布的字体名称。同步更新类型、能力 schema、示例、双语 README、迁移条目、第三方许可与部署说明。将双向排序仍使用的 `bidi-js` 类型声明从 MSDF 专用声明中移出，并保留其许可。[公共选项](https://github.com/mapseekai/emap/blob/7f8ef05f29786fe2d4d615b18ad97fc449ca305d/src/engine/map/map-options.ts) · [Tasklane 池](https://github.com/mapseekai/emap/blob/7f8ef05f29786fe2d4d615b18ad97fc449ca305d/src/integrations/tasklane/runtime.ts) · [打包清单](https://github.com/mapseekai/emap/blob/7f8ef05f29786fe2d4d615b18ad97fc449ca305d/package.json)
- [x] 清理示例构建时，把几何 Worker 从现有 `msdfAssets()` 单独保留下来。检查其他 Worker 和可选 MapLibre 插件仍可独立加载。生成能力 schema 后执行 `pnpm run typecheck:contracts`、`pnpm run api:check-surface`、`pnpm run capabilities:check`、`pnpm run architecture:check`、`pnpm run test-layout:check` 及受影响 Vitest。[示例资源复制](https://github.com/mapseekai/emap/blob/7f8ef05f29786fe2d4d615b18ad97fc449ca305d/packages/examples/build/runtime-assets-plugin.ts)
- [ ] 运行 `pnpm run examples:verify`、`pnpm run test:luma`、`pnpm run bundle:smoke` 和 `pnpm pack --dry-run`。从打包产物装入样例，复核无旧 Worker、HarfBuzz、msdfgen 或 WOFF 字形请求，几何 Worker 仍可用。记录包内旧字形资产数为零和清理前后的包大小。发布前使用仓库的 `pnpm run release:verify`。

## 本地验收记录

用 MapLibre 6.8.0 的解码器逐码点对照固定 NotoCJK 样本。另从实际打包文件载入 eMAP，在 Apple M4 的 Chromium 绘制 Bright 的“上海 A1”、两行点标注、斜向线标注、面标注和面积单位。Canvas2D、WebGL2、WebGPU 在 DPR 1、1.5、2 下均能绘制。三个 256 码点分片各请求一次，热平移没有新下载，也没有重复上传未变图集。单张 1024 × 1024 GPU 字形纹理由 4 MiB 降至 1 MiB。分别触发 WebGL2 上下文丢失和 WebGPU 设备销毁后，两个后端都只重传一次现有 CPU 图集。恢复前后的 760 × 520 画面逐像素相同，PBF 请求数保持为三次。[固定样本与来源](https://github.com/mapseekai/emap/blob/7f8ef05f29786fe2d4d615b18ad97fc449ca305d/test/fixtures/glyphs/README.md)

同机回环 HTTP 对照使用旧版原有字体路径和新版 PBF。冷态从应用文字样式算到首个完整标注可见。热态每轮预热 12 帧再采集 90 帧，统计同步 CPU 提交 p95。

| 后端 | 冷态中位数，旧版 → 新版 | 热帧 p95 中位数，旧版 → 新版 | 配对轮数 |
| --- | ---: | ---: | ---: |
| Canvas2D | 29.2 → 60.1 ms | 0.60 → 0.70 ms | 5 |
| WebGL2 | 187.1 → 57.5 ms | 1.80 → 1.70 ms | 2 |
| WebGPU | 143.1 → 38.2 ms | 1.55 → 1.35 ms | 2 |

Canvas2D 冷态增加了等待远程字形的步骤。热态从逐字绘制改为复用整条标注的位图，五条标注由初版的 34 次绘制回到 5 次。最终热帧比旧版高 0.10 ms，约 17%，相当于本次 Chromium 的一个计时刻度。测量文字按设备像素中心采样后，11–12 px 的深色像素计数在各 DPR 的最小值、中位数和最大值与 WebGL2 相差最多一个像素。

包内 ESM 验证了底图换源、迟到分片、样式 HTTP 失败、撤下底图、自定义底图协议及几何 Worker。使用同一打包器、相同文件范围，压缩包从 19,320,944 B 减至 4,045,947 B，旧字形资源为零。`examples:verify`、`bundle:smoke`、`pnpm pack --dry-run`、类型、架构、能力清单、格式和 lint 检查通过。Vitest 全量运行通过 5,466 个用例，另有 61 个跳过。七份浏览器规格登记了 112 个用例，实机操作通过 Ego Lite Chromium 完成。Firefox、Safari 和完整 Playwright 发布矩阵留待发布前执行。

## 三份候选与选择依据

三份独立规划对共享 PBF 解码与三个后端的方向一致。每格依次为主评初分和独立交叉评审分。计分上限在候选提交前固定，分数表示对方案的判断。

| 候选 | 在线协议 25 | 三后端 25 | 完整替换 20 | 生命周期 15 | 可验收性 15 | 总分 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [A　接口与渐进绘制](candidates/a.md) | 23 / 23 | 23 / 23 | 18 / 17 | 13 / 14 | 14 / 14 | 91 / 91 |
| [B　地图共享字形库](candidates/b.md) | 17 / 23 | 22 / 24 | 18 / 20 | 14 / 14 | 13 / 13 | 84 / 94 |
| [C　两阶段整体替换](candidates/c.md) | 16 / 23 | 19 / 20 | 17 / 20 | 14 / 13 | 11 / 13 | 77 / 89 |

主评初选 A，理由是字符串接口与样式契约一致，且慢分片能够让路。交叉评审选 B，理由是主图和测量文字共享同一个明确的资源所有者，而且旧字体 API 退出彻底。复核 `CanvasRenderService` 与覆盖层的实际入口后，决定以 **B 为底稿**。把 B 的嵌套配置改成 A 的字符串接口很局部；把仅属于 Painter 的字库补成可跨图层和覆盖层共享的生命周期，影响更大。

采纳 A 的请求就绪顺序、带符号基线样本和测量退出测试。采纳 C 对复杂字群的明确处置与 WebGPU 行步长检查。最终稿增加已提交样式的来源优先级，解决换底图后两个端点分离的问题。A 的旧字体别名、B 写死的描边半径、C 对缺少字库的整层拒绝均不采用。按最小改动原则复用 eMAP 定位与避让，按整体重写目标一次退出旧管线，按可独立验证的阶段安排切换。

选型时使用 MapLibre GL JS 6.8.0 绘制参考图，并解码了 Bright 在线服务的三个分片。实施后的 eMAP 结果见本地验收记录。
