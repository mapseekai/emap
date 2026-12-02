# 原生 GPU 栅格渲染

正式地图的 `RasterRenderService` 继续沿用 CPU/Worker 着色与重投影流程，并将结果瓦片交由所选后端合成显示。需要直接在 GPU 中处理原始 UInt8 / UInt16 数值纹理、实现零重传实时拉伸与波段切换时，可使用 `luma-raster` 和 `luma-25d` 提供的原生数值栅格路径。

## 适用范围与约束

- **支持格式**：北向上（north-up）、非调色板、1–4 波段的本地 UInt8 与 UInt16 GeoTIFF / BigTIFF，以及同目录外部 `.tif.ovr` 金字塔。
- **坐标与重投影**：原生 GPU 路径使用影像源 CRS。需要跨 CRS 重投影、其他像素数据类型（如 Float32）、调色板或独立 mask 时，使用正式 Canvas 流程（`geotiff-viewer` 或 `renderer: 'canvas2d'`）。
- **外部 OVR 配对**：文件夹加载模式下，按相对路径自动配对同目录同名 `.tif.ovr` 文件（避免子目录同名串配），COG 直接读取内部 IFD。金字塔层级校验支持整数缩减倍率下的精确 `ceil` 尺寸。

## 读取与纹理上传管线

### 未压缩条带局部窗口读取

共享 GeoTIFF Reader 中的 `readUncompressedStripWindow` 对满足 `Compression=1`、`Predictor=1`、`PlanarConfiguration=1`、同质 8/16/32-bit 无符号整数及原生字节序的本地条带 TIFF，按实际列范围计算字节区间，通过 file-backed Blob slices 合并批量读取（每批最多 256 行、目标上限 4 MiB，单次输入窗口上限 32 MiB）。该优化位于共享 Reader 中，正式 Canvas 与 GPU 路径均直接受益，不改写原始文件。不满足条件的压缩或稀疏条带自动回退原有解码路径。

### Worker 打包与 GPU Halo 复用

- **直接交错打包**：可选 `readTexture` 接口在 Worker 内将解压块直接写入 interleaved RGBA8 / RGBA16 输出缓冲（未使用通道填 0），通过单个 transferable `ArrayBuffer` 传回主线程并上传至 `rgba8uint` 或 `rgba16uint` 纹理，省去主线程二次重组，保留 UInt16 原始位深。
- **核心区 + 1 像素 Halo**：二维分块 TIFF 仅读取互不重叠的核心区域，双线性采样所需的 1 像素边框与四角通过 GPU-to-GPU 拷贝直接从已驻留邻块的核心区复制，不触发 CPU 回读或插值。条带数据按 256 像素虚拟窗口走精确列窗口路径。目标块在全部必需边缘就绪后才发布，旧分辨率覆盖仅保留在未完成区域；NoData 区域同样获得独占所有权，防止半透明瓦片重复叠加。
- **片元采样与高精度裁剪**：纹理缓存键仅含 `(level, x, y)`，不包含样式。波段选择、NoData 剔除、双线性权重归一化、拉伸与透明度全部在 shader 中执行，样式调整零重读、零纹理重传。CPU 在 Float64 空间先将屏幕外顶点裁剪到视口，片元按真实像素中心计算纹理坐标，避免高倍率缩放与高 DPR 下出现跨像元偏移。WebGPU 路径使用无深度附件的单采样 framebuffer。

## 调度与内存预算

| 配置项 | 上限与说明 |
| --- | --- |
| 解码缓存预算（`blockCacheBytes`） | `openGeoTIFF` 可选参数，范围 **8–256 MiB**（限制单源跨 Worker 解码缓存总量；省略时按存储自适应；`luma-raster` 示例显式设为 **32 MiB**） |
| 并发解码与打包队列 | 每源最多 **2** 个在途读取任务；单批上传输出上限 **8 MiB**，打包路径单 Worker 最多 **2** 并发解码任务；计入源级 **64 MiB** 并发解码预留 |
| GPU 纹理软预算 / 硬预算 | 软预算 **32 MiB**（`luma-raster` 示例）；可见工作集上限 **128 MiB**；含过渡画面的硬上限 **256 MiB**，超限明确报错，不静默降精度 |
| 每帧上传预算 | 约 **6 ms / 帧**，配合上传队列背压；交互期间暂停新读取，已有纹理随相机继续绘制 |

资源口径说明：

- 32 MiB 软预算仅约束单类缓存；浏览器进程总占用另包含多缓冲画布（高 DPR 下像素存储按 DPR² 放大）、交换链、驱动缓存与临时解压缓冲。各项指标存在包含关系且峰值不同步，不可直接相加。
- 源切换、移除图层或 `dispose()` 时取消在途读取，清空打包暂存区并释放全部纹理与 uniform buffer。

## 本地示例与验证

运行 `pnpm examples:luma` 后打开 `/mapseekai/emap/examples/luma-raster/`，可选择单个 TIFF、TIFF + OVR 或整个文件夹（每次显示下拉框选中的单个影像，多影像目录镶嵌暂未支持）。

```bash
pnpm exec vitest run \
  src/domain/raster \
  src/integrations/geotiff \
  src/engine/rendering/raster \
  test/integration/raster
pnpm build && pnpm examples:build
EMAP_BENCHMARK_DATA_DIR="/path/to/data" \
  pnpm exec playwright test --config playwright.luma.config.mjs \
  luma-raster-dynamic.spec.mjs luma-raster-progress.spec.mjs
```

性能与内存剖析脚本（需提供本地授权数据目录）：

```bash
pnpm benchmark:luma:raster:dynamic --data-dir "/path/to/data" --trials 2 --out test-results/raster-dynamic
pnpm profile:luma:raster:memory --data-dir "/path/to/data" --backends webgl,webgpu --dprs 2 --cycles 3 --out test-results/raster-memory
```

尚未覆盖项：多影像同时镶嵌、在线 HTTP COG 远端压测、跨 CRS GPU 网格重投影、以及 Windows / Safari / Firefox 上的原生数值栅格专项性能验证。
