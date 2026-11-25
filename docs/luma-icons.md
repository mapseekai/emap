# 现有点图层的图片符号

推荐新代码使用父图层的 `symbol.layout` 和 `symbol.paint`，以下原生接口仍然兼容。参见 [附属 Symbol 样式映射](luma-symbol-style.md)。

## 配置与所有权

图标通过 `CircleLayerSpecification.icon` 绑定到现有点图层，共用图层 ID、数据源和图层树节点。点图层 ID、原始坐标、属性、MultiPoint、现有点聚合和 `label` 注记保持原来的所有权。`Emap.setLayerIcon(id, options)` 替换整个配置，传入 `null` 恢复普通点。非点图层拒绝 icon 配置，非法配置不会覆盖旧配置。读取配置时会复制嵌套数组。

```ts
map.addLayer({
  id: 'poi', source: 'poi', type: 'circle',
  paint: { 'circle-radius': 4, 'circle-color': '#2563eb' },
  icon: { url: '/images/poi.png', size: 32, anchor: [0.5, 1] },
  label: { field: 'name', fontSize: 14, haloWidth: 1.5 },
});
map.setLayerIcon('poi', {
  url: '/images/poi.png', size: 40, anchor: [0.5, 1],
  rotation: 25, offset: [0, -2], opacity: 0.8,
});
map.setLayerIcon('poi', null);
```

| 属性 | 行为 |
| --- | --- |
| `url` | PNG、JPEG、WebP 或自包含 SVG 的 URL，支持 HTTP(S)、blob 和 image data URL |
| `enabled` | 默认开启，设为 false 时保留配置并显示原点符号 |
| `size` | 默认 32。数字表示 CSS 像素高度并保持宽高比，数组表示显式 `[宽, 高]` |
| `anchor` | 裁剪图片中的归一化锚点，默认 `[0.5, 0.5]`，定位针通常为 `[0.5, 1]` |
| `rotation` | 屏幕空间顺时针角度，围绕锚点旋转，默认 0 |
| `offset` | 旋转后额外的屏幕 CSS 像素偏移 `[x, y]`，默认 `[0, 0]` |
| `opacity` | 取值范围 0 到 1，默认 1 |
| `tint` | 可选 CSS 颜色。设置后保留图片 alpha 并用指定颜色替换 RGB，省略则保留原色 |
| `rect` | 可选图集像素裁剪 `[x, y, width, height]`，必须完整位于图片内 |

尺寸每个维度限制为 1 到 512 CSS px，数字尺寸按宽高比解析后也不得超过 512。偏移限制在正负 512 像素以内，裁剪像素必须为整数。透明度独立于原来的 circle paint。原 circle paint 会继续保留，用于关闭图标、加载期间或加载失败后的普通点回退。

## 共享图集

多个点图层使用同一个 `url` 和不同 `rect` 时，系统只读取、解码和上传一次图片。例如图集中第二个 64×64 图标：

```ts
map.setLayerIcon('poi', {
  url: '/images/poi-atlas.png', rect: [64, 0, 64, 64],
  size: 32, anchor: [0.5, 1], tint: '#d93456',
});
```

每个点图层使用一种图标配置，已有的 filtered 点图层可以各自配置符号。图集由应用提供，通过同一 URL 和不同 rect 选择子图。

## 渲染与性能

luma 在原来的点或 LOD GPU Buffer 上实例化图标四边形，不复制整套点数据，也不在主线程逐点重新计算屏幕坐标。高低位坐标和 2.5D billboard 投影复用现有相机。图标在所属点图层的绘制步骤中显示，保留点与线面之间的顺序。文字仍是独立的绑定注记绘制步骤，注记位置会为图标的保守屏幕范围留空。

着色、透明度、尺寸、偏移和旋转均在 GPU 中处理，同一图片的这些参数改变时不重新上传纹理。图集采样限制在裁剪区内，防止线性采样读到相邻图标。图标默认始终面向屏幕且保持 CSS 尺寸。图片使用普通颜色纹理。SVG 以 image 模式一次解码后上传，既不会执行其中的脚本，也不会作为 HTML 插入页面。该路径保留彩色图片和头像的原色，MSDF 文字则使用独立的距离场纹理。低分辨率图片放大仍会变糊，因此需要提供合适分辨率的图片。地图手势快照期间沿用上一帧，停止后重绘。

未设置 icon 时，系统既不建立图标图片缓存，也不发起图片请求。启用后沿用现有 point LOD 代表点。图标体积、透明区与 overdraw 会影响 GPU 成本，帧率需按实际符号样式测量。点聚合使用既有密度显示规则，每格显示原始代表点。

正式 Emap 默认 Canvas 路径使用相同的配置、图片、过滤与 LOD 选择以及层级顺序。Canvas 着色变体单独受 8 MiB 缓存预算约束，而 luma 着色不生成额外彩色纹理。

## 加载、安全与释放

图片请求最多并发 4 个，每张编码文件不超过 8 MiB，尺寸不超过 4096×4096。缓存最多保留 32 张活动图片，解码后的像素合计不超过 32 MiB。GPU 纹理还服从既有 renderer 图片预算。这些预算不包含浏览器网络和解码临时开销、点数据、注记缓存或 URL 配置字符串。跨域图片服务需提供 CORS。系统按图片格式、协议和凭据规则校验图片 URL，请使用不含明文用户名和密码的地址。建议 SVG 自包含并声明 width 和 height。包含外部引用或有缺陷的图片可能无法解码，资源按图片解码后绘制。

加载、解码或裁剪失败不会冻结底图，渲染器保留普通点并报告错误。luma 面板显示失败原因并支持重试。正式 Canvas 通过 warning 事件报告错误。隐藏或移除最后一个所有者，或替换数据源时，系统取消未完成的请求、关闭位图并释放纹理；晚到的图片会直接关闭，不得覆盖新配置。相机与样式变化不会重新发起同一图片请求。

拾取和顶点编辑依据原始点几何，图标随所属点更新。当前符号为静态、面向屏幕的图层级配置。

## 现有示例

运行 `pnpm examples:luma` 后打开现有的 `luma-benchmark`、`luma-25d` 或 `luma-vertex-editing`。展开“点图标（替换现有点符号）”，选择已有点图层并开启图标。面板提供定位针、医院、相机和旗帜预设，可选择本地图片或输入 URL，并调整样式。这些预设仅是测试用 SVG 图片，不增加图层类型。切换图片时系统会清除旧图集裁剪区。

## 验证

```sh
pnpm exec vitest run src/engine/map/icon.test.ts src/engine/rendering/icons \
  src/engine/providers/workspace/layers.test.ts src/integrations/luma/gpu-renderer.test.ts
pnpm build && pnpm examples:build
EMAP_BENCHMARK_DATA_DIR='/path/to/authorized/data' \
  pnpm exec playwright test --config playwright.luma.config.mjs luma-icons.spec.mjs
```

浏览器测试使用可验证的 RGBA 图案，检查两套后端的每个实例、透明孔洞、锚点、旋转、图集 UV、着色与透明度、DPR 2、普通点回退、注记共存和源释放。真实 `points.geojson` 测试检查点 LOD 和暖帧坐标与纹理上传次数，不用演示数据代替真实吞吐数据。

设计参考了 deck.gl IconLayer 的图片图集、锚点、屏幕偏移与 mask 设计，本实现未引入 deck.gl：
- https://deck.gl/examples/icon-layer
- https://deck.gl/docs/api-reference/layers/icon-layer
