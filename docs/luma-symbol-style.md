# 附属 Symbol 样式映射

## 附属样式能力

现有点、线、面图层通过 `symbol: { layout, paint }` 配置附属文字与图标，共用父图层的 ID、数据源和图层树节点。属性采用常见 MapLibre 名称与单位约定，由 emap 校验并映射到现有渲染器，支持的属性见下表。

`symbol.ts` 负责纯校验和单位映射，`symbol-compat.ts` 处理旧接口，`symbol-layer.ts` 只在添加图层、替换样式或设置属性时生成现有 `LabelOptions` 或 `IconOptions`。MSDF、HarfBuzz、字体 Worker、图片缓存、点 LOD、透视相机、GPU shader、避让和拾取全部沿用原有实现。渲染循环不编译 Symbol Style，不扫描源要素，也不引入新网络请求。

## 完整用法

```ts
map.addLayer({
  id: 'poi',
  type: 'circle',
  source: 'poi',
  paint: { 'circle-radius': 4, 'circle-color': '#2563eb' },
  symbol: {
    // emap 本地资源声明。相同 URL 仍由已有图片缓存共享。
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
  },
});

map.setSymbolLayoutProperty('poi', 'text-size', 20);
map.setSymbolLayoutProperty('poi', 'icon-size', 1.5);
map.setSymbolPaintProperty('poi', 'text-color', '#b42318');
map.setSymbolPaintProperty('poi', 'icon-opacity', 0.6);
map.setSymbolLayoutProperty('poi', 'text-offset', null); // 删除显式值，恢复默认
const style = map.getLayer('poi')?.symbol; // 深拷贝，适合保存或编辑 JSON
```

`setLayerSymbol(id, style)` 替换整个附属样式，不做隐式深合并。`removeLayerSymbol(id)` 同时移除文字和图标，保留父图层和普通点符号。它与 `setLayerSymbol(id, null)` 完全等价，前者更适合表达移除附属符号的意图。两个单属性接口只更新对应的 `layout` 或 `paint`，传入 `null` 或 `undefined` 删除属性。只修改父几何时继续使用 `setPaintProperty`，它不路由 text 或 icon 属性。

## 支持的映射

| 对外属性 | 现有内部参数与行为 |
| --- | --- |
| `text-field` | 简单的 `['get', field]` 映射为 `label.field`，其他安全表达式或固定字符串映射为 `label.text` |
| `text-size` | 映射为 `label.fontSize`，基准 CSS px 为 6 到 96，默认 14；拉远最低 12px（配置更小字号时保持配置值），放大最多恢复基准字号 |
| `text-font` | 单个字体家族或字面名称映射为 `fontFamily`，内置 Noto 的 Regular 与 Bold 后缀可映射字重 |
| `text-offset` | 将 em 乘以基准 `text-size` 换算为屏幕像素 offset，配置字号改变后重新换算，默认 `[0, 0]` |
| `text-allow-overlap` | 映射为 `label.allowOverlap` |
| `text-padding` | 映射为 `label.padding`，单位 CSS px |
| `text-color` / `text-halo-color` / `text-halo-width` | 对应原有文字颜色、描边颜色与宽度 |
| `icon-image` | 查找 `symbol.images`，取得已有 URL 和可选 rect |
| `icon-size` | 倍率乘以资源声明的基准尺寸，0 表示关闭图标并恢复普通点 |
| `icon-anchor` | 将九种命名锚点映射为 `[x, y]` 归一化锚点 |
| `icon-rotate` | 屏幕顺时针角度，围绕锚点旋转 |
| `icon-offset` | 先乘 `icon-size`，再按 `icon-rotate` 旋转，映射为现有屏幕像素偏移 |
| `icon-opacity` / `icon-color` | 对应原有透明度与 alpha 蒙版单色着色 |
| `symbol.layout.visibility` | 只开关附属文字和图标，不隐藏父几何 |

父图层的 `layout.visibility`、过滤器与源数据版本仍独立生效。点注记默认位于点正上方且水平居中，保留点半径外 3px 的间距；线注记沿线定位，面注记使用内部锚点，默认开启跨图层碰撞避让。`text-offset` 设置定位结果的屏幕偏移。字号、描边与碰撞范围同步缩放，显式偏移保持屏幕像素单位。

## 图片与字体资源

`symbol.images` 是 emap 的图片资源声明表。每项包含 `url`、必需的 `size` 和可选 `rect`。`size` 是基准 CSS 像素高度（数字，保持裁剪图片的宽高比），或显式 `[width, height]`。它与源图片分辨率独立，例如 64px 的高清图可以声明 32px 基准高度。`icon-size: 2` 将基准 32px 放大为 64px，不重新解码或上传图片。

同一图片的不同子图使用 `rect: [x, y, width, height]`（原图像素）。应用显式提供尺寸、URL 和裁剪区域，`icon-image` 以图层级名称引用该声明表。引用不存在的名字会在设置时抛错，原样式保持不变。声明表最多 32 项，已有图片尺寸、缓存与文件预算仍有效。图标映射后的尺寸仍须在 1 到 512 CSS px 内（`icon-size` 为 0 时除外），超范围会明确拒绝而非截断。

`text-font` 接受一个字体家族或字面名称。可用 `['sans-serif']`、`['serif']`、`['monospace']`、`['Noto Sans SC']`，也接受内置 `['Noto Sans SC Bold']` 等名称。任意自定义字体仍需要真实 TTF、OTF 或 WOFF1 轮廓 URL，字体轮廓通过上述字体文件 URL 加载。

参考 QGIS 的注记设置组织方式，通用文字外观继续放在 `layout` 和 `paint`，而高级 GIS 注记行为放在更直观的 `symbol.labeling`：

```ts
map.setLayerSymbol('roads', {
  layout: { 'text-field': ['get', 'name'], 'text-size': 16, 'text-font': ['Noto Sans SC'] },
  paint: { 'text-color': '#243447', 'text-halo-color': '#fff', 'text-halo-width': 1.5 },
  labeling: {
    placement: 'parallel', // auto / horizontal / parallel，沿用原有定位算法
    priority: ['get', 'rank'], // 高值优先，不冒充 symbol-sort-key 的低值优先
    maxLabels: 500,
    // fontUrl: '/fonts/custom.ttf', fontWeight: 700, fontStyle: 'italic',
    // enabled: false,
  },
});
```

`minScale` 和 `maxScale` 仍为 CSS 像素与源坐标单位比值，接入时按该单位配置。图标通常完全使用 `layout`、`paint` 和 `images`，只有旧接口中的自定义归一化锚点和独立 `enabled` 需要兼容时，才放在 `symbol.icon: { anchor, enabled }`，显式 `icon-anchor` 始终优先。

## 兼容与验证规则

未提供 `symbol` 的旧 `label` 与 `icon` 配置及 API 保持原行为。`symbol` 存在时它是唯一权威配置，`getLayer()` 中的 `label` 和 `icon` 是映射后的兼容视图。同一个 `addLayer` 配置里同时出现时以 `symbol` 为准，不在两套配置之间猜测优先级。旧的 `setLayerLabel` 和 `setLayerIcon` 在这种图层上会同步改写对应 `symbol` 通道并保留另一通道。单属性新接口作用于旧图层时，先无损映射其当前 `label` 或 `icon`，再修改目标属性。

设置时先完成克隆、校验与单位转换，再一次性更新图层，出错时不修改原状态或父图层列表。表达式使用现有安全子集，不引入 eval 或函数回调。当前只有 `text-field` 和 `labeling.priority` 支持属性表达式，颜色、字号、旋转和图标选择仍为图层级常量。未知键、错误的 layout 或 paint 分组、多字体 stack、未实现的 `text-anchor`、`symbol-sort-key`、`icon-text-fit` 和 `text-opacity` 等都会明确拒绝，接入时以已列出的属性及效果为准。

## 测试与示例

原有 benchmark、2.5D 和顶点编辑页面的注记与图标面板改为写入 `symbol`。字号和偏移分别展示 px 与 em，图标同时展示基准尺寸与缩放倍率，并可以展开查看实际 `symbol` JSON。

```sh
pnpm exec vitest run src/engine/map/symbol.test.ts src/engine/map/symbol-compat.test.ts \
  src/engine/map/symbol-layer.test.ts src/engine/providers/workspace/layers.test.ts
pnpm build && pnpm examples:build
pnpm exec playwright test --config playwright.luma.config.mjs luma-symbols.spec.mjs
```

浏览器检查对同一数据、同一相机比较映射配置与旧原生配置的完整 RGBA SHA-256，并验证样式调整时沿用 MSDF 图集和点 GPU buffer、UI 数据回写、错误回滚与图层 ID 不变。

单位与属性名称参考：
- https://maplibre.org/maplibre-style-spec/layers/#icon-size
- https://maplibre.org/maplibre-style-spec/layers/#icon-offset
- https://maplibre.org/maplibre-style-spec/layers/#text-offset
