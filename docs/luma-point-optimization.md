# GeoArrow 参考下的全精度点渲染优化

## 点绘制能力与参考来源

本阶段为独立 luma 示例提供全精度圆点绘制优化，沿用原始 mapshaper dataset 以及路径和面几何算法，该阶段的正式入口仍使用 Canvas preset。实现参考了本地 `deck.gl-geoarrow` 提交 `b3b93c3821d26a386a5ed44f74ec184ad1d14b0d`（包源码版本 0.4.2，底层安装 deck.gl 9.3.0），emap 继续使用 luma 10.0.0-alpha.1，未把参考库的旧版 luma 加入生产依赖。

官方 README 展示了 320 万点，但未给出该演示的完整硬件、样式、视口和 FPS 测量矩阵。因此本轮没有将 README 演示当作等价基准，而是使用用户提供的完整 `points.geojson` 与 `pppp.geojson` 进行实测。

来源：
- https://github.com/geoarrow/deck.gl-geoarrow
- 本地 `packages/deck.gl-geoarrow/src/layers/scatterplot-layer.ts`
- 本地 deck.gl 9.3.0 的 `scatterplot-layer.ts`、`scatterplot-layer-vertex.glsl.ts`、`scatterplot-layer-fragment.glsl.ts`

## 实现

本轮直接借鉴了连续二进制实例数据、四顶点 triangle-strip、紧凑圆形包围区域与解析抗锯齿。XY 高低位坐标 Buffer 保持不变，视图变化时不重建原始点 Buffer，也不做抽稀、合并点、坐标吸附、减小半径或降低 DPR。普通实心圆不再走任意标记形状的通用片元计算，空心圆和其他符号保留原有路径。

emap 另外实现了同色不透明覆盖优化：将连续同色、样式 alpha 恰好为 1 的圆点跨分块排成一个 run，先绘制所有完全覆盖样本，再绘制分数覆盖边缘，两遍都保留全部实例。覆盖度不足 1 时从不取整为 1，分数边缘仍按 source-over 混合。不同颜色、半透明要素、线面图元、栅格以及空心符号都会打断 run，以保持原有绘制顺序。小圆点跳过额外的 core pass；标准模式则使用同一圆形着色器并关闭覆盖优化。

在同色且同不透明度的 run 中，任一样本只要被 `alpha=1` 覆盖，其他同色点就不能改变它的最终结果，因此可以借助私有深度附件跳过这些样本的后续混合，无需改变几何。WebGL2 与 WebGPU 共用该逻辑。深度重置不写颜色，且绕过了 luma v10 WebGL 中 `depthCompare: always` 会关闭深度测试、无法实际写深度的行为。所有普通图元均忽略该覆盖深度。

## 测量条件与结论边界

测试环境为 Apple M4、16 GiB 内存、Headless Chrome 153，CSS 绘图区 1238×450，DPR 1.25。固定视图下各模式预热 6 帧、采样 30 帧；远景为完整范围视图的 `exp(-3.2)`，近景为 16 倍。所有模式保持半径 3 CSS px、`alpha=1` 和 4×MSAA，机器上的其他用户服务未停止。

rAF FPS 记录浏览器的回调节奏，GPU 完成和最终呈现需独立采样。截图、像素读回与文件 SHA-256 校验均不计入帧率。这些固定视图数值不能与此前 ABBA 导航轨迹结果直接计算倍率。

原始版来自本次修改前的本地构建快照，标准模式使用新解析圆形着色器但不开启覆盖优化；GeoArrow 参考组实际导入了该库的点层，用相同的 native dataset 坐标构造测试用 Arrow 批次，仅作固定原点平移以保留投影精度，并校验投影像素及实际 draw 提交的总实例数。参考组在近景下仍提交完整点表，emap 在近景下使用可见空间分块；全范围和远景双方均提交全部点，因此近景的 draw-call 和 CPU 差异需按各自实际空间裁剪工作量解读。

性能测试使用完整的真实文件。像素回归用同一真实点文件的原始坐标子集构造重叠和颜色顺序场景，不作为吞吐测试数据。标准与自动模式覆盖了 12 种组合、3 个 DPR 和 2 个后端，按逐通道检查像素差异，而非仅检查有像素绘制。该一致性结论针对同一解析圆形标准路径而言，不代表与旧导数抗锯齿或任意浏览器逐位相同。

最大的覆盖优化收益限于同色不透明圆点；半透明、不同颜色频繁交错与其他符号需分别测量。

## 本次固定视图复测

| 原始文件 | 视图 | 旧版 WebGL2 FPS | 优化 WebGL2 FPS | 旧版 WebGPU FPS | 优化 WebGPU FPS |
|---|---|---:|---:|---:|---:|
| points.geojson | 全范围 | 46.15 | 60.00 | 19.57 | 60.01 |
| points.geojson | 远景 | 5.79 | 60.00 | 3.21 | 31.04 |
| points.geojson | 近景 | 60.00 | 60.00 | 60.00 | 60.01 |
| pppp.geojson | 全范围 | 9.00 | 60.01 | 4.07 | 32.73 |
| pppp.geojson | 远景 | 1.15 | 17.65 | 0.61 | 6.34 |
| pppp.geojson | 近景 | 60.00 | 59.99 | 60.00 | 60.00 |

同一批原始坐标、同样 3 CSS px 半径、`alpha=1` 和 4×MSAA 下的 WebGL2 参考对比：

| 原始文件 | 视图 | 新标准圆点 FPS | 真正 GeoArrow 点层 FPS | 自动优化 FPS |
|---|---|---:|---:|---:|
| points.geojson | 全范围 | 60.01 | 60.01 | 60.00 |
| points.geojson | 远景 | 6.29 | 5.63 | 60.00 |
| pppp.geojson | 全范围 | 11.61 | 11.77 | 60.01 |
| pppp.geojson | 远景 | 1.28 | 1.18 | 17.65 |

此表来自第二轮固定视图复测，包含 14 个完整文件与模式组合、42 组测量；第一轮均值保存在 `first-pass-means.json`，结论方向一致。全范围和远景提交了全部 250,988 或 1,660,384 个原始点。所有最终模式都有实际绘制像素，未捕获页面或 GPU 错误；原文件哈希不变，释放后几何 Buffer 与 Worker 归零。GeoArrow 原生 instanced draw 的实例累计数已独立核对通过，测试不使用空白画布或跳过重绘的 FPS。

结论表明：WebGL2 下 25 万点极远景约 60 FPS，166 万点全范围约 60 FPS，但 166 万点极远景仍只有约 17.65 FPS。WebGPU 虽有改善，但在同一极远景下仍仅约 6.34 FPS，该视距仍需继续优化。在这种密集重叠条件下，GeoArrow 标准渲染也会变慢，但这并不否定其 README 在演示条件下显示 320 万点的能力。最大的远景收益来自额外的同色不透明覆盖优化，四顶点组织和 luma 版本的独立影响需隔离测量。

## 复现

```bash
pnpm examples:build
node scripts/benchmark-luma-points.mjs --data-dir '/Users/zhang/Desktop/测试数据' --gpu webgl --frames 30 --reference-dir /Users/zhang/code/emap-reference/deck.gl-geoarrow --output test-results/geoarrow-point-optimization/webgl
node scripts/benchmark-luma-points.mjs --data-dir '/Users/zhang/Desktop/测试数据' --gpu webgpu --frames 30 --output test-results/geoarrow-point-optimization/webgpu
EMAP_BENCHMARK_DATA_DIR='/Users/zhang/Desktop/测试数据' pnpm exec playwright test --config playwright.luma.config.mjs test/browser/luma-points.spec.mjs
```

两条性能命令串行执行，脚本只监听本机 4194 端口并在完成后关闭。参考仓库保持只读，原始数据不修改也不上传。可选参数 `--baseline-dir` 用于指向旧版 examples dist 快照。测试输出目录由 Git 忽略，逐帧样本和截图保留在本地。本次工作未提交、未推送、未发布。

## 本轮验证

- 相关单元和回归测试共 47 项，浏览器完整套件 13 项，另加 WebGPU 下两份原始点数据的编辑回归 2 项。
- 逐像素对照覆盖 12 种叠加场景、3 个 DPR 和 2 个后端，共 72 组，在相同标准圆形着色器下逐通道差异均为 0。
- 五份完整真实文件均已验证选择、拖动、取消、撤销与重做、Worker 坐标更新以及资源释放。
- 本次修复了全精度改造中 Worker 返回分块 ID 而渲染缓存期待分块对象的契约不一致问题，接口现已显式声明；同时新增了圆点半径控制的裁剪扩张，避免中心在视口外但大半径符号可见时被错误剔除，默认 3 px 仍沿用 8 px 余量。
- 类型、架构、测试布局、生产构建以及文档和示例验证均已通过。性能产物与浏览器回归使用独立输出目录，避免回归清理历史测量。
