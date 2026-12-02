# 符号、注记与图标

点、线、面图层通过 `symbol: { layout, paint, labeling, images }` 声明附属文字与图片符号，复用父图层的 ID、数据源、过滤条件和图层树节点，不新增独立图层。旧版 `label` 和 `icon` 接口继续兼容，但新代码统一使用 `symbol`。

## 用法与配置所有权

```ts
map.addLayer({
  id: 'poi',
  type: 'circle',
  source: 'poi',
  paint: { 'circle-radius': 4, 'circle-color': '#2563eb' },
  symbol: {
    images: { marker: { url: '/images/marker@2x.png', size: [24, 32] } },
    layout: {
      'icon-image': 'marker',
      'icon-size': 1,
      'icon-anchor': 'bottom',
      'text-field': ['get', 'name'],
      'text-size': 14,
      'text-offset': [0, 1.2],
      'text-allow-overlap': false,
    },
    paint: {
      'icon-opacity': 1,
      'text-color': '#243447',
      'text-halo-color': '#ffffff',
      'text-halo-width': 1.5,
    },
    labeling: {
      placement: 'auto', // 'auto' | 'horizontal' | 'parallel'
      priority: ['get', 'rank'], // 高值优先
      maxLabels: 500,
    },
  },
});

map.setSymbolLayoutProperty('poi', 'text-size', 20);
map.setSymbolPaintProperty('poi', 'icon-opacity', 0.6);
map.setSymbolLayoutProperty('poi', 'text-offset', null); // 删除显式值，恢复默认
map.removeLayerSymbol('poi'); // 等价于 setLayerSymbol('poi', null)
```

- **原子替换**：`setLayerSymbol(id, style)` 整体替换配置，不做隐式深合并。校验、克隆与单位转换在提交前完成，出错时保持原状态不变。
- **单属性更新**：`setSymbolLayoutProperty` 与 `setSymbolPaintProperty` 仅更新对应通道，传 `null` 或 `undefined` 删除属性。父几何样式仍由 `setPaintProperty` 管理。
- **兼容规则**：同时提供 `symbol` 与旧版 `label` / `icon` 时以 `symbol` 为准，`getLayer()` 中的 `label` 和 `icon` 返回映射后的兼容视图（深拷贝）。在旧图层上调用单属性新接口会先无损映射现有配置。
- **严格校验**：仅 `text-field` 与 `labeling.priority` 支持 emap 安全表达式子集（拒绝 `eval` 和回调）；其余属性均为图层级常量。未知键、错误分组、多字体 stack 及未实现属性（如 `text-anchor`、`symbol-sort-key`、`icon-text-fit`、`text-opacity`）会直接抛错。

## Symbol 属性映射

属性命名与单位参考 MapLibre Style Specification，在添加图层或更新样式时映射到内部 `LabelOptions` / `IconOptions`，渲染循环内不重复编译。

| 属性 | 映射行为与约束 |
| --- | --- |
| `text-field` | `['get', field]` 映射为 `label.field`；其余安全表达式或固定字符串映射为 `label.text`（`0` 与 `false` 可显示，空值/空串/对象忽略） |
| `text-size` | 基准 CSS px，范围 `6`–`96`，默认 `14`；拉远最低缩至 `12px`（若配置更小则保持配置值） |
| `text-font` | 单个字体家族或字面名称，如 `['sans-serif']`、`['Noto Sans SC']`、`['Noto Sans SC Bold']`（数值字重以 `600` 分界） |
| `text-offset` | 单位 `em`，乘以基准 `text-size` 换算为屏幕像素偏移，默认 `[0, 0]` |
| `text-allow-overlap` | 是否允许覆盖已有注记，默认 `false` |
| `text-padding` | 碰撞边距（CSS px） |
| `text-color` / `text-halo-color` / `text-halo-width` | 文字颜色、描边颜色与描边宽度（`0`–`12` CSS px） |
| `icon-image` | 引用 `symbol.images` 中的键名；引用未声明键名时抛错 |
| `icon-size` | 基准尺寸倍率；`0` 关闭图标并回退普通点 |
| `icon-anchor` | 九种命名锚点映射为归一化 `[x, y]`（定位针通常为 `bottom` / `[0.5, 1]`） |
| `icon-rotate` | 屏幕顺时针角度，围绕锚点旋转 |
| `icon-offset` | 先乘 `icon-size` 再按 `icon-rotate` 旋转，换算为屏幕像素偏移（范围 `±512` px） |
| `icon-opacity` / `icon-color` | 透明度（`0`–`1`）与 alpha 蒙版单色着色（省略则保留原图颜色） |
| `symbol.layout.visibility` | 仅开关附属文字和图标，不隐藏父几何 |

高级 GIS 注记选项置于 `symbol.labeling`：`placement`（`auto` / `horizontal` / `parallel`）、`priority`（高值优先）、`maxLabels`（`1`–`10,000`）、`minScale` / `maxScale`（CSS 像素与源坐标单位比值）、`fontUrl`、`fontWeight`、`fontStyle`、`enabled`。兼容旧接口自定义归一化锚点时可使用 `symbol.icon: { anchor, enabled }`，但显式 `icon-anchor` 始终优先。

## 文字定位与 MSDF 渲染

### 定位与避让

- **点注记**：默认置于点正上方且水平居中（留 3px 间距，启用图标时避让图标保守包围盒），尝试 8 个周边位置；MultiPoint 每要素最多一条。
- **线注记**：选取最长可见线段链中点，按局部方向旋转并保持正向可读（`placement: 'horizontal'` 强制水平）；短于文本或剧烈弯折的候选跳过。
- **面注记**：基于原始环按偶奇规则扫描内部跨度，排除孔洞并支持凹面与多部件，锚点保证位于有效面内部；定位不依赖显示简化顶点。
- **避让**：所有图层共享屏幕包围盒碰撞网格，高优先级优先，同优先级上层图层优先。

### MSDF 管线与字体资源

GPU 路径采用 HarfBuzz（bidi / 脚本 / 连字排版）+ FreeType / `msdfgen-wasm` 在独立 Worker（`emap-msdf-worker.js`）中按 glyph ID 懒生成 RGB 多通道有符号距离场，以线性 `rgba8unorm` 纹理上传。描边与填充分两个 pass 绘制，同一字形在不同 DPR 和 `12`–`96` px 字号间复用。默认以 48 px/em、32 px 距离范围生成，超宽描边自动切换 64 / 128 / 256 距离档位。Canvas2D 路径继续使用浏览器位图文字。

- **内置字体**：自托管 Fontsource OFL 字体包（Noto Sans SC、Noto Serif SC、Noto Sans Mono），按 Unicode 子集懒加载，部署时需保留 `emap-msdf-worker.js` 同级的 `msdf/` 目录（总产物体积约 18 MiB）。
- **自定义字体**：通过 `labeling.fontUrl` 加载 TTF、OTF 或 WOFF1（拒绝 WOFF2），需满足同源或 CORS，支持宿主授权的 `blob:` URL，不扫描系统字体。内容更新后需更换版本化 URL。
- **缺字回退**：MSDF 缺字或彩色 emoji 自动以整段文字回退到浏览器位图图集并经 GPU 合成。`missingGlyphs` 与 `bitmapFallbackLabels` 分别统计缺字数与回退条数。字体加载失败报告错误但不阻塞底图渲染。

## 图片符号与共享图集

`symbol.images` 声明图层级图片资源（最多 32 项），每项含 `url`（PNG / JPEG / WebP / 自包含 SVG，支持 HTTP(S)、`blob:`、`data:image/*`，拒绝含明文凭据的 URL）、必需的 `size`（基准 CSS px 高度或 `[width, height]`）和可选 `rect: [x, y, width, height]`（原图整数像素裁剪区）。

- 多个图层共用同一 `url` 与不同 `rect` 时仅解码和上传一次，采样限制在裁剪区内，避免线性滤波渗入邻图。
- GPU 路径在现有点或 LOD 缓冲上实例化四边形，尺寸、旋转、偏移、透明度和着色均由 shader 计算，修改样式不重传纹理。SVG 按 image 模式单次解码，不执行脚本。
- 图片加载或裁剪失败时回退为父图层普通点符号并上报错误；图层隐藏、移除或替换数据源时取消在途请求并释放纹理与位图。

## 资源预算

| 资源项 | 上限与说明 |
| --- | --- |
| 注记候选 / 显示数量 | 单视图最多处理 **20,000** 候选、显示 **2,000** 条；单图层默认 **1,000** 条（`maxLabels` 上限 **10,000**，受视图上限约束） |
| 文本长度与行数 | 最长 **256** Unicode 码点，最多 **4** 行 |
| MSDF / 位图回退图集 | 各最多 **4** 张 `1024×1024` RGBA 纹理（CPU 与 GPU 载荷各约 **32 MiB**）；每视图最多 **65,536** 字形实例、**4,096** 条排版缓存 |
| 字体 Worker 缓存 | 原始字体缓存上限 **32 MiB**（WASM 堆另计） |
| 图片符号尺寸与文件 | 编码文件 ≤ **8 MiB**，原图 ≤ **4096×4096**，映射后 CSS 尺寸 **1**–**512** px |
| 图片符号并发与缓存 | 最多 **4** 并发请求；最多 **32** 张活动图片，解码总像素 ≤ **32 MiB**（Canvas2D 着色缓存另设 **8 MiB** 上限） |

## 回归测试

```bash
pnpm exec vitest run \
  src/engine/map/symbol.test.ts \
  src/engine/map/symbol-compat.test.ts \
  src/engine/map/symbol-layer.test.ts \
  src/engine/map/label.test.ts \
  src/engine/map/icon.test.ts \
  src/engine/rendering/labels \
  src/engine/rendering/icons \
  src/integrations/msdf
pnpm build && pnpm examples:build
pnpm exec playwright test --config playwright.luma.config.mjs \
  luma-symbols.spec.mjs luma-labels.spec.mjs luma-icons.spec.mjs
```
