# luma 选择与顶点编辑示例

本示例位于 `luma集成` 分支，访问入口为 `/mapseekai/emap/examples/luma-vertex-editing/`。

## 使用

在已有示例 preview 服务中打开上述页面。没有服务时，从仓库根目录运行：

```bash
pnpm examples:luma
```

服务默认监听本机 4187 端口。已有 4187 服务时不要重复启动，构建后刷新浏览器即可。页面初始化为空，既不读取未授权路径，也不生成性能测试数据。选择本地 GeoJSON 后点击“加载文件”，可以一次选择多个文件并通过下拉框逐个加载。

单击选择一个原始要素并在右侧查看原始属性，小图斑可点击“定位选中”放大。也可按数据图层和 0 起始要素行号选择。行号按数据集行顺序确定，属性表的 `id` 或 `fid` 是独立字段。选择“顶点编辑”后拖动白色顶点。橙色边界保留原始几何，红色短线为移动预览。点和 MultiPoint 可移动单个原始点组件，线和面使用原生 mapshaper vertex ID。

松开鼠标提交一次编辑，按 Esc 取消尚未提交的拖动。Ctrl/Cmd+Z 撤销，Ctrl/Cmd+Shift+Z 或 Ctrl+Y 重做。拖动空白处平移，滚轮缩放。移动共享节点时所有顶点副本及闭合环首尾一起移动，共享边邻接要素也随之联动。清除选择不撤销已提交编辑。重新加载文件会丢弃内存编辑和历史，不会覆盖磁盘文件。

“导出选中 GeoJSON”只导出当前选中要素的原始精度几何及属性。为保留源坐标值，导出使用含 CRS 的 GeoJSON 2008，不会暗中重投影到 WGS84。RFC 7946 输出使用 WGS84，需要按该输出约定转换。

## 运行链路

读取文件沿用 benchmark 的流式 GeoJSON Worker。主线程持有原生 mapshaper dataset，数据 Worker 保留派生显示副本。选择与历史复用 emap 的 `FeatureQuery`、`LayerRegistry`、`Selection`、`EditHistory` 和 `VertexMoveCommand` 来移动原始几何顶点。

查询源明确禁用 DisplayArcs，当前选中要素的轮廓和顶点同样从原始坐标读取。点背景默认显示全部原始点，开启点 LOD 后目标网格为 3 CSS px。面填充保持原始边界，背景描边可选择 Canvas 屏幕过滤。拖动期间不修改源坐标也不重做面三角化，只绘制相邻原始线段的预览。松开鼠标后，命令修改原始坐标、增加 `editVersion`、清除选择查询索引并传递坐标补丁。Worker 串行处理有序 revision，只更新受影响 arc 和 chunk 的包围盒。旧的完整缓存保留到新填充和描边全部就绪后，再按版本同步替换，不显示缺块或混合版本。同一视图的未受影响屏幕描边复用原有资源。有效的原始三角网连接可以复用，结构改变时重新三角化。选中后的底图缓存不含编辑手柄，原始轮廓、拖动预览与手柄实时通过 luma 绘制，不等待后台面重建。撤销与重做通过相同补丁路径同步，不会只恢复高亮层却留下旧背景。

## 编辑范围与提交条件

本示例支持单要素选择与顶点移动，背景和高亮均由 luma 绘制。Canvas 对照对象仍由共享 benchmark 基础设施持有，但本页不绘制 Canvas 图层。

本入口用于独立 GPU 编辑验证，正式 viewer 与 editor 的接入说明见 [三种渲染后端](renderer-backends.md)。首次大文件导入、选择索引及显示缓存准备仍有等待成本。编辑后的 Worker 缓存更新期间暂不接受下一次编辑，原始数据不会写回磁盘。

## 验证

浏览器验收只使用用户授权的 `points.geojson`、`building.geojson`、`lucc.geojson`、`pppp.geojson` 和 `big.geojson` 全文件。契约单测的小型几何仅用于验证闭合环、共享节点、洞和多点组件语义，不作为性能数据。

```bash
pnpm build
pnpm examples:build
EMAP_BENCHMARK_DATA_DIR="/Users/zhang/Desktop/测试数据" \
  pnpm exec playwright test --config playwright.luma.config.mjs test/browser/luma-editor.spec.mjs
```

测试检查真实指针拖动与取消、撤销与重做、Worker 编辑坐标、GPU 像素及错误、释放后的资源，并比较测试前后原始文件 SHA-256，确认不修改磁盘数据。

### 本轮真实文件验收

五份文件均完整导入。测试逐个检查原始要素行号 0 的选择、实际指针拖动、Esc 取消、撤销、重做、选中导出精确回放，以及 Worker 返回几何是否包含修改后的坐标。

| 文件 | 完整导入要素数 | 本次移动的原生顶点与点组件 | 更新显示分块 |
| --- | ---: | ---: | ---: |
| points.geojson | 250,988 | 1 个点组件 | 1 |
| building.geojson | 251,014 | 2 个原生顶点 | 2 |
| lucc.geojson | 9,384 | 3 个原生顶点 | 2 |
| pppp.geojson | 1,660,384 | 1 个点组件 | 1 |
| big.geojson | 483,268 | 2 个原生顶点 | 1 |

“多个原生顶点”指闭合环首尾或共享节点的坐标副本一起移动，对应同一个拓扑位置。五个测试均验证了实际 WebGL 像素、GL error 为 0、页面异常为空、释放后的 Worker 数与 GPU 几何字节计数归零，且原文件 SHA-256 不变。功能验收覆盖上述选定要素和几何场景，编辑 FPS、其他要素及其他不合法几何需专项测试。

## LUCC 刷新修复

加载和上下文恢复期间不发布部分几何帧，窗口调整也必须等待准备完成。编辑中背景纹理与实时覆盖层分开，避免复杂面的重建阻塞顶点反馈。普通局部移动可复用经检查的原始三角网，大范围移动引起洞归属变化时仍需完整重建受影响面，状态栏会标明后台同步。验证和测量口径见 [LUCC 编辑刷新](luma-editor-refresh.md)。

## 深度缩放的位置对齐

原始编辑手柄、轮廓和背景共用修正后的 high 与 low 坐标投影。本轮测试覆盖 WebGL2 和 WebGPU、多 DPR、过滤开关、背景复用和 CPU 命中位置拖动。说明及真实 LUCC 像素结果见 [深度缩放精度](luma-zoom-precision.md)。
