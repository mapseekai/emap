# 栅格内存压力与掉帧审查

本轮审查日期为 2026-09-22，测试设备为 `zhangdeMac-mini.local`（Apple M4、16 GiB RAM、Chrome 153）。代码位于 `luma集成` 分支，HEAD 为 `8384334e`；动态栅格、后续放大优化以及本轮内存修改均保留在工作区，尚未提交或推送。测试仅使用用户授权的完整 FUS TIFF 与 `GJ_COG_zip.tif`，未改写原文件、生成替代性能数据或上传数据。

## 缓存管理与实测结论

页面中配置的 32 MiB 仅约束单类缓存的软预算，浏览器总内存还包含许多其他资源。此前 FUS 另有一套独立的自适应 Worker 解码缓存；此外在高 DPR 下，Canvas、交换缓冲以及浏览器 GPU 进程的内存占用远高于数据纹理本身。本轮限制了实验页的源解码缓存大小、复用了打包暂存空间，并降低了诊断面板的刷新频率。

在所测操作中，未发现活跃纹理或 Worker 持续累积的现象，但长期运行稳定性仍需持续采样验证。受控测试也未复现持续性的严重掉帧。少数长帧与系统换页现象需要结合 GC 日志与系统调度记录进一步区分原因。

## 测量口径

- 标准矩阵使用 1280×900 浏览器窗口、1280×678 CSS px 地图区域，覆盖 2 份文件、3 个后端以及 DPR 1 和 2。修改前后各运行 12 个独立 Chrome 上下文，每例执行 4 轮往返缩放与平移、连续滚轮与拖动、2 次重新加载以及卸载。
- 大视口矩阵使用 1920×1080 浏览器窗口、1920×858 CSS px 地图区域和 DPR 2，覆盖 2 份文件与 2 个 GPU 后端。修改前后各运行 4 个上下文，每例执行 3 轮，并单独开启 Chrome trace。
- V8 heap 与 `backingStorageSize` 约每 250ms 采样一次，Worker 按 `isolateId` 去重。`backingStorage` 包含 ArrayBuffer 和外部字符串等分配，不等同于纯栅格样本；采样间隔内的瞬态峰值可能被漏采。
- macOS footprint 在检查点读取，下表进程列记录检查点最大值，连续硬件峰值需另行采样。`renderer` 列为隔离测试浏览器的 renderer 进程组总和，包含空白与备用 renderer 的基线占用；`GPU` 列为同一隔离浏览器的 GPU 进程占用，涵盖驱动、合成及交换缓冲开销，不等同于独占显存或数据纹理大小。
- 帧率统计排除了强制 GC 和 footprint 探针阶段，生产代码也不会调用 GC。rAF 间隔仅反映浏览器回调节奏，实际显示器的 presentation 时序与前台窗口行为需单独采样。
- 各层内存指标之间存在包含或共享关系，且峰值不会同时发生，因此堆内存、ArrayBuffer、纹理与进程 footprint 各自按对应口径列出。测试期间未清空操作系统文件缓存，也未关闭其他运行中的应用。

## 修改前的大视口内存

下表单位为 MiB，数值均为 1920×858 CSS、DPR 2 条件下的采样或检查点最大值。

| 文件 | 后端 | 页面 JS 堆 | 页面 backing | Worker backing | 数据纹理 | renderer 进程组 | GPU 进程 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| fus | webgl | 16.0 | 52.9 | 152.0 | 56.4 | 390.8 | 787.6 |
| fus | webgpu | 12.7 | 68.1 | 153.9 | 64.5 | 382.6 | 650.8 |
| gj | webgl | 12.8 | 32.8 | 165.4 | 30.6 | 343.7 | 705.2 |
| gj | webgpu | 10.6 | 57.6 | 193.1 | 36.3 | 303.0 | 605.8 |

在空白页状态下，上述 GPU 进程已占用约 257–324 MiB，renderer 进程组约占 144–151 MiB，这属于浏览器的基础开销。在 1280×678 CSS 视口下测试 FUS 时，WebGL 的 GPU 进程检查点最大值从 DPR 1 的约 308 MiB 升至 DPR 2 的约 549 MiB。同尺寸 RGBA8 画布从 DPR 1 变为 DPR 2 时，像素存储量在数学上增大为 4 倍；本示例又同时保有地图画布与 GPU 覆盖画布，再加上多缓冲和驱动占用，进一步放大了开销。

## 已落实的改动

1. `openGeoTIFF` 新增可选参数 `blockCacheBytes`（范围 8–256 MiB），用于限制单个数据源在所有 Worker 中的解码缓存总量；未指定时继续使用原有的布局自适应策略。`luma-raster` 示例为 Canvas 和 GPU 对照组统一显式传入 32 MiB。浏览器总内存仍包含其他资源，并发解码临时数据与 GPU 纹理继续分开管理，共享正式 viewer 的默认配置未作改动。
2. 修复原始数值读取路径的缓存统计：`readWindow` 响应现在也会更新各 Worker 的缓存驻留量，不再因未执行 CPU `renderTile` 而将后台缓存显示为 0，同时仍不会把原始读取误计为已呈现瓦片。
3. UInt16 打包过程复用同一个有界工作区，不再为每张纹理重新分配 RGBA16 数组。写入时不与源样本产生别名冲突，每次覆盖全部通道，上传后即供下次复用，并在 `dispose` 时释放。这两份文件通常仅需约 2.02 MiB 的打包暂存空间。
4. 诊断 JSON 不再在每个渲染帧重建并写入 DOM，改为最多约每 250ms 或状态切换时更新，同时新增了内存分项说明。
5. 修正渐进像素测试中的采样竞争：等待已放行批次的上传队列排空后，再同步核对截图与已完成区域清单，其余真实读取结果仍保持阻塞。测试继续要求已完成区域与最终图像之间零不匹配，像素断言未放宽。

以上改动没有降低 DPR、改选更粗的 overview、量化 UInt16，也没有改变 NoData、双线性滤波与透明度语义。

## 修改后的大视口内存

| 文件 | 后端 | 页面 JS 堆 | 页面 backing | Worker backing | 数据纹理 | renderer 进程组 | GPU 进程 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| fus | webgl | 12.7 | 27.7 | 91.0 | 36.3 | 288.8 | 771.1 |
| fus | webgpu | 12.1 | 51.9 | 88.9 | 34.4 | 285.8 | 625.0 |
| gj | webgl | 12.5 | 24.7 | 177.4 | 30.6 | 293.9 | 747.2 |
| gj | webgpu | 10.8 | 29.4 | 171.0 | 36.3 | 362.8 | 600.1 |

改动后，FUS 在 GC 检查点仍存活的 Worker backing 从约 123.5 MiB 降至 30.5–34.9 MiB（含缓存与目录等数据），比 JS 小对象堆的降幅更显著；在标准视口中，该值也从约 114.5–127.9 MiB 降至 30.5–34.9 MiB。GJ 的解码缓存原本就接近 30 MiB，因此限制预算后常驻变化较小，其短期 Worker backing 仍约 171–189 MiB，GC 后回落至约 31 MiB。GJ 解压临时内存仍需分阶段剖析，GC 前后差额主要反映短生命周期对象。缩小缓存后，重复访问已被淘汰的视图可能需要重新读块，本轮不认为所有加载动作都会变快。

## 掉帧、GC 和系统压力

在大视口 trace 中排除探针和人工 GC 阶段后，修改前主线程单次 GC 最大约为 1.8–4.6ms，修改后约为 1.8–3.5ms，这些数值不足以表明 GC 是用户感知掉帧的主因。修改后 4 例测试在滚轮和拖动期间的最大 rAF 间隔约为 16.8ms；在整个非探针工作段内，GJ WebGL 出现过一帧约 33.4ms 的间隔；标准矩阵中仍有少量约 50ms 的事件。因此，本轮确认降低了可控内存开销，但没有建立“修复前持续掉帧、修复后完全消除”的对照证据。

系统 swap 已用量在标准基线开始前约为 12.84 GiB，标准复测结束时约为 8.94 GiB，本轮续测前约为 8.07 GiB。测试期间伴随系统级换入换出以及其他应用负载。由于 swap 已用量包含其他应用与系统的占用，不能等同于当前页面分配量；同理，OS 进程 footprint 的前后变化也同时受代码和后台负载影响。判断机器是否处于内存压力下，应结合 Activity Monitor 的 Memory Pressure 和实时 swap 速率，不能仅看剩余内存或单个缓存指标。

## 生命周期与后续验证

经过多次重复加载后，页面在 GC 后的存活堆大小基本保持稳定（仅保留诊断与测试计数对象）；卸载后活跃 Worker 数为 0，跟踪纹理、打包暂存与活动队列均归零。由于浏览器和驱动保留的分配器缓存可能不会立刻归还给操作系统，本轮未将尚未回落的 footprint 直接判定为内存泄漏，但也未执行长时间运行的完整驱动泄漏审计。

测试尚未覆盖 Windows、Safari、Firefox、同时加载两份影像的场景，也未采集用户现有 Chrome 标签页的内容。后续值得继续关注 GJ 解码中间缓冲复用、无用画布背板以及更精细的上传预算，但这些收益尚未在本轮实现。上述扩展计划已记录在本地报告中，本轮未向外部问题系统写入数据。

## 复现

```bash
cd /Users/zhang/code/emap
pnpm examples:luma
# 页面：/mapseekai/emap/examples/luma-raster/?gpu=webgl 或 ?gpu=webgpu
# 以下命令在另外一个终端运行，只清理其自己的Chrome和测试服务：
pnpm profile:luma:raster:memory --data-dir "/Users/zhang/Desktop/测试数据" --out test-results/raster-memory-next
pnpm profile:luma:raster:memory --data-dir "/Users/zhang/Desktop/测试数据" --width 1920 --height 1080 --dprs 2 --backends webgl,webgpu --cycles 3 --trace --out test-results/raster-memory-stress-next
```

脚本使用 4197 预览端口和 9231 调试端口，并在启动前校验端口空闲，不会操作已有的 4187 服务。以上命令与数值仅针对本轮 macOS 和 Chrome 环境有效。原始检查点、逐帧记录与进程记录保存在 `test-results/raster-memory-audit/{baseline,after,stress-trace,after-stress}/memory.json`，GC trace 另存为 gzip 压缩包，`summary.json` 为导出摘要。两份源文件的大小与修改时间在测试前后保持不变，未对 24.85GB 文件做全量哈希。

## 参考口径

- Chrome 官方内存工具说明位于 https://developer.chrome.com/docs/devtools/memory-problems。
- Chrome DevTools Protocol 的 `Runtime.getHeapUsage` 会按不同 isolate 分别记录 `usedSize` 与 `backingStorageSize`。
- Apple Activity Monitor 内存说明位于 https://support.apple.com/guide/activity-monitor/view-memory-usage-actmntr1004/mac。
- MDN 强制布局时长定义位于 https://developer.mozilla.org/en-US/docs/Web/API/PerformanceScriptTiming/forcedStyleAndLayoutDuration。

以上链接仅用于解释指标定义。所有 FUS 和 GJ 实测数据均来自本地真实文件测试，用于复现本机的测量方法与结果。

## 最终验证结果

本轮共通过 262 项相关单元与集成回归（25 个文件）以及 26 项浏览器回归，后者包括 12 项真实 TIFF 数值、8 项渐进补图、4 项固定栅格覆盖以及 2 项 LUCC 编辑和加载检查。此前 DPR 2 渐进测试中截图与区域清单不同步的问题已修正，重测通过严格的零不匹配断言，并继续使用原有的严格精度容差。

`docs:verify`（含类型、公开类型合约、示例类型、API 面、示例及中英文文档构建与校验）和 `architecture:check` 均通过。大视口复测结束后，六个实现文件的 SHA-256 与最终代码保持一致。原始验证日志保存在 `test-results/raster-memory-audit/unit-final.log` 以及 `completion/browser-final.log`、`completion/docs-verify.log` 和 `completion/architecture.log`。本轮未创建新提交，也未推送代码。
