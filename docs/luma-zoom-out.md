# luma 近景退远：缓存依赖修复

## 屏幕路径独立提交与缓存修复

基于用户完整真实数据的复现表明：当近景淘汰了屏幕外的原始缓存后，退远时会先恢复原始 GPU 分块，再生成真正使用的屏幕过滤路径，且快照一直等到两类数据全部就绪才替换。在这个过程中，LUCC 的缓存按最近使用时间淘汰了昂贵的完整面三角网，而 big 又重复构建原始路径作为屏幕描边的依赖。

`BenchmarkRenderers` 现在允许屏幕路径独立提交，原始路径仅在原始 A/B 对照、关闭过滤或过滤明确回退时才需要。精简的原始统计信息单独保留，不再为了统计而重建坐标。缓存优先淘汰非活跃的原始线，再淘汰面，字节预算仍为 256 MiB，不增加几何化简或修改过滤规则。快照更新会记录每个最新交互视图，手势结束后不再误启动上一个近景的准备任务。

原始 mapshaper dataset、拓扑、填充与孔洞、选择与编辑以及绘制顺序全部保留。该阶段的正式地图仍使用 Canvas，本次修改范围限于 `luma-benchmark` 与 `luma-vertex-editing`。首次导入和超出缓存预算的面数据仍可能耗时较长；屏幕坐标仍需随视图重新计算，不能把固定视图暖重绘帧率解释为零等待。

## 验证方式

测试完整导入了真实数据，关闭 PointLod，开启 Canvas 微小 arc 过滤与半设备像素过滤。从 16× 近景分别执行 7 次和 15 次真实滚轮事件（每次缩放倍率为 `exp(-0.4)`），目标视图约为初始范围的 0.973× 和 0.0397×，即近似完整范围与远景。计时从最后一次 wheel 调用完成及 16 ms 采样间隔后开始，直到当前完整画面替换快照，计时期间不调用 `setView` 或 `settle` 预热。计时包含了停止防抖、屏幕路径准备、绘制和完成同步，记录的是操作结束至画面就绪的墙钟时间。测试前通过 `setView(16)` 到达近景并触发缓存淘汰，因此测得的是已导入数据的缓存恢复时间，首次加载另行计时。

```bash
pnpm examples:build
pnpm benchmark:luma:zoom-out --data-dir /Users/zhang/Desktop/测试数据 --assert-refill
```

独立的 4195 loopback 服务在脚本结束后关闭，不会停止或重启用户的 4187 服务。原始测量位于 `test-results/luma-zoomout-before/` 和 `test-results/luma-zoomout-verified/`。


### 像素检查的时间点

Chrome WebGPU 在本轮页面呈现后再次读取 canvas 会得到透明像素，但浏览器截图与渲染完成时保存的图像正常。因此像素验证读取完成时保存的同尺寸图像，检查其视图与最新视图一致后再与重新完整绘制的同视图结果比较，不把空白像素或上一次近景图像当作通过结果。初次无效读回记录单独保存在测试目录中，未用于性能结论。

## 本机实测

测试环境为 Apple M4、16 GiB 内存、Headless Chrome 153，视口 1238×450 CSS px、DPR 1，运行于非独占机器上的单轮样本，目标环境可按本节命令复测。

| 文件 | API | 目标 | 改动前等待 ms | 改动后等待 ms | 原始线重建 | 面重建 | 原始缓存 MiB |
|---|---|---|---:|---:|---:|---:|---:|
| big.geojson | webgl | fit | 1598 | 318 | 0 | 0 | 250.53 |
| big.geojson | webgl | far | 1281 | 265 | 0 | 0 | 250.53 |
| lucc.geojson | webgl | fit | 11400 | 298 | 0 | 0 | 255.18 |
| lucc.geojson | webgl | far | 10164 | 250 | 0 | 0 | 255.18 |
| building.geojson | webgl | fit | 未测 | 183 | 0 | 0 | 152.81 |
| building.geojson | webgl | far | 未测 | 181 | 0 | 0 | 152.81 |
| points.geojson | webgl | fit | 未测 | 298 | 0 | 0 | 7.66 |
| points.geojson | webgl | far | 未测 | 332 | 0 | 0 | 7.66 |
| pppp.geojson | webgl | fit | 未测 | 316 | 0 | 0 | 50.68 |
| pppp.geojson | webgl | far | 未测 | 480 | 0 | 0 | 50.68 |
| big.geojson | webgpu | fit | 未测 | 281 | 0 | 0 | 250.53 |
| big.geojson | webgpu | far | 未测 | 281 | 0 | 0 | 250.53 |
| lucc.geojson | webgpu | fit | 未测 | 347 | 0 | 0 | 255.18 |
| lucc.geojson | webgpu | far | 未测 | 232 | 0 | 0 | 255.18 |
| building.geojson | webgpu | fit | 未测 | 235 | 0 | 0 | 152.81 |
| building.geojson | webgpu | far | 未测 | 181 | 0 | 0 | 152.81 |
| points.geojson | webgpu | fit | 未测 | 284 | 0 | 0 | 7.66 |
| points.geojson | webgpu | far | 未测 | 365 | 0 | 0 | 7.66 |
| pppp.geojson | webgpu | fit | 未测 | 315 | 0 | 0 | 50.68 |
| pppp.geojson | webgpu | far | 未测 | 517 | 0 | 0 | 50.68 |

改动前 WebGL2 在 LUCC 退远时每次都会重新构建 121 个完整面分块，big 则会先重建 185 个原始线分块再去准备屏幕路径。改动后本轮 10 个文件与 API 组合、共 20 次转换中，原始线与面的重复构建均为 0；系统仍会重新生成当前视图的屏幕路径，未改变过滤结果。两个后端的原文件哈希均未变，释放后数据 Worker 和跟踪的 GPU 几何字节归零。

表中缓存不包含原始 dataset、属性、屏幕过滤缓存、纹理或浏览器和驱动内存，总峰值内存需另行测量。WebGPU 未测改动前的同路线基线，因此不把 WebGL2 旧值当作 WebGPU 的加速比。

初始导入仍需数秒到数十秒。本修复针对导入完成之后的退远恢复，超出预算的面三角网仍会被淘汰。关闭屏幕过滤或过滤必须回退到原始几何时，原始线 Buffer 仍需按需重建。

## 代码与复现

主要改动位于 `packages/examples/src/luma-benchmark/renderers.ts`，回归测试位于 `test/examples/luma-zoom-out.test.ts` 与 `test/browser/luma-zoom-out.spec.mjs`。原始统计和帧截图保存在 `test-results/luma-zoomout-verified/`，之前的失败诊断单独保留。本轮未提交、未推送、未发布。


## 验证结论

204 项相关单元与回归测试通过，19 项针对性浏览器用例通过，另有 6 项 WebGPU 原始编辑用例通过。测试覆盖了完成帧像素与原始缓存补齐后重绘结果一致、真实滚轮方向中途改变、原始 A/B 对照、点聚合开关、五份文件的选择移动取消及撤销重做、空过滤块不触发原始恢复，以及源文件和资源释放检查。类型、公共类型契约、示例类型、架构、测试布局、生产构建、中英文文档及示例验证均已通过。
