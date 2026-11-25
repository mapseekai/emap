# 0.14.2 发布复核（2026-10-18）

## 版本与授权边界

- npm 官方 registry 的 `latest` 标签当前指向 `0.14.2`，该版本已于北京时间 **2026-10-06 09:37:24** 发布，并非待首次发布的新版本。
- npm 元数据中的 `gitHead`、初始工作树 HEAD、`origin/master` 以及远端 `v0.14.2` 标签解引用结果均为 `18bef5e7f8adbd7d3b86749faf8bfad52352ea48`。
- 初始工作树处于干净状态。本次修复属于 `Unreleased` 范围，保留现有版本号与已发布标签。
- 本次复核未执行 `npm publish`、代码推送、重新打标签或 GitHub Release 写入。
- 本机测试环境为 macOS 15.6.1 arm64、Node.js 22.23.1 与 pnpm 11.15.1。

相关依据见 [发布清单](release-checklist.md) 与 [npm 0.14.2 元数据](https://registry.npmjs.org/@mapseekai%2Femap/0.14.2)。

## 已完成的修复

1. 将 `browser:install` 调整为先安装 Firefox 和 WebKit，再检查 Chrome。旧命令在检测到系统已安装 Chrome 时会提前返回成功，从而遗漏其余浏览器；该问题已通过缺失 Firefox 时的 GPU 预检复现。修复后的命令成功安装了所需浏览器，且未强制重装现有 Chrome。
2. 为 CHANGELOG 补齐了 0.14.1 和 0.14.2 的比较链接，并将 `Unreleased` 的比较基点更新为 0.14.2。
3. 通过父依赖范围限定了四个工具链版本，从而解除五条新增审计阻塞，未修改审计豁免列表。

| 依赖范围 | 原版本 | 固定版本 | 阻塞公告 |
| --- | --- | --- | --- |
| `express > proxy-addr` | 2.0.7 | 2.0.8 | [GHSA-jqcg-44mw-7w3h](https://github.com/advisories/GHSA-jqcg-44mw-7w3h) |
| `webpack-dev-server > compression` | 1.8.1 | 1.8.2 | [GHSA-vc2v-76pw-4v95](https://github.com/advisories/GHSA-vc2v-76pw-4v95) |
| `@docusaurus/core > tinypool` | 1.1.1 | 2.1.2 | [GHSA-5gmw-xhrv-c9v3](https://github.com/advisories/GHSA-5gmw-xhrv-c9v3)、[GHSA-85c8-ppgw-ccpr](https://github.com/advisories/GHSA-85c8-ppgw-ccpr) |
| `launch-editor > shell-quote` | 1.10.0 | 1.11.0 | [GHSA-pqg4-j6r4-53mv](https://github.com/advisories/GHSA-pqg4-j6r4-53mv) |

Tinypool 的兼容性还通过了 Docusaurus 使用的 `worker options`、`workerData` 与 `worker state` 断言验证。最终 `pnpm install --frozen-lockfile` 安装顺利通过。

## 发布包检查

- 下载 npm 原始 tarball 并核对 registry 声明的 SHA-512 完整性，校验通过。
- npm 线上包与本地生产包均包含 **985 个文件**；本地包的 **37 个 export 目标**与 **81 处相对模块引用**全部存在。
- 打包产物完整包含 Worker、CSS、类型声明、SQL WASM 与 MSDF 资源，未混入源码目录、测试文件、`node_modules`、环境文件或 sourcemap。
- 将构建目录字符串及其派生的 SQL.js chunk 文件名归一化之后，两个包的运行时代码完全一致。由于依赖中包含构建机绝对路径，原始 tarball 无法做到逐字节复现，因此不将归一化比较描述为字节一致。
- 其余差异仅来自本次 CHANGELOG 与安装脚本修正，以及 pnpm 打包时自动移除的 `packageManager` 和 `prepublishOnly` 字段，未改变公共 API 或版本号。
- 最终本地 tarball 的 SHA-256 为 `ed4e41792c34a8c6b4013853beb56057a5036d1b581ef2e5aa5a3e3ae01e2423`。该构建产物仅用于本地复核，不会覆盖 npm 上已发布的同名版本。

## 验证记录

完整的 `pnpm run release:verify` 已**通过，退出码为 0**，涵盖全部本地门禁、Playwright 测试以及三浏览器像素检查。

- 在最终锁文件下，源码、类型、导出、架构、能力、构建及文档检查全部通过。
- 单元测试共 4,414 项通过、56 项跳过；DuckDB-Wasm 集成测试共 464 项全部通过。
- 首轮运行曾有一条用例触发 5 秒超时；单独复跑该用例在 146 ms 内通过，随后重跑完整单元套件也全部通过，过程中未放宽超时时间或测试断言。
- 现有的 release checklist 回归测试共 20 项全部通过。
- 依赖修复后的生产环境审计通过，审计沿用了原有的文档工具链临时豁免（到期日为 **2026-12-31**）。该结果并不表示审计零告警，当次报告仍包含 878 条已获允许的文档依赖路径。

## 浏览器与导航证据

- 测试浏览器版本为 Chrome 155.0.8059.40、Playwright Firefox 156.0（revision 1554）和 Playwright WebKit 26.6（revision 2369）。
- GPU 预检结果显示，三种浏览器的 WebGL2 均正确读回红色像素；Chrome 和 Firefox 的 WebGPU 成功创建 adapter 与 device，且纹理与 canvas snapshot 均正确读回绿色像素。WebKit 没有 WebGPU adapter，按现有发布范围完成验收。
- 0.14.2 核心导航恢复回归测试涵盖 199 个带标签点与 20 个隐藏图层，在 Chrome 和 Firefox 的 Canvas2D、WebGL2、WebGPU 以及 WebKit 的 Canvas2D、WebGL2 上共 **8 项全部通过**。
- Ego Browser 手工流程验证全部通过：从中文第一张地图页面切换语言至同一路由的英文页面；验证 `container` 参数能够正确跳转至静态 API 的有效锚点；在两种语言下分别进入 GeoJSON 示例、加载默认 fixture，再通过返回文档链接回到原语言页面。随后已保存地图截图并关闭临时浏览器任务。
- 最终生产构建在 Chrome、Firefox 和 WebKit 上的导航复核共 **3 项全部通过**。三个浏览器均在两种语言下完成了从第一张地图、API 参数锚点、GeoJSON 示例再回到原语言文档的完整往返，且未产生 `pageerror`。
- 完整 Playwright 测试共 **945 项通过、288 项跳过、0 项失败**；三浏览器的 Canvas 像素检查各执行 11 项，共 **33 项全部通过**。由于本地未提供外部大型 TIFF、向量数据目录及恢复测试 TIFF 路径，相关既有用例按原规则跳过；此外另有部分基于平台特性、WebGPU 恢复与缓存以及 GC 检测条件的既有跳过项。测试未用合成数据冒充真实数据验收。
- 4173 端口复用了当前仓库已启动的 Vite preview 进程。我们确认了该进程的工作目录，并核对其返回的 HTML、JavaScript 和 CSS 共 5 个文件与最终构建产物字节一致。

| 浏览器 | 通过 | 跳过 | 失败 |
| --- | ---: | ---: | ---: |
| Chrome | 344 | 108 | 0 |
| Firefox | 337 | 115 | 0 |
| WebKit | 264 | 65 | 0 |

测试未将 Playwright WebKit 等同于原生 Safari 验收；原生 Safari 下的 WebGPU 表现、跨平台矩阵以及最低 Node 精确版本的兼容性未在本机补测。

## 本地证据

原始日志、npm tarball、本地 tarball、文件哈希比较和导航证据保存在以下路径：

```text
/private/tmp/emap-release-0.14.2-20261018/
```

主要文件包括 `npm-metadata.json`、`package-check.json`、`package-comparison.json`、`package-normalized-comparison.json`、`browser-gpu-final.log`、`release-verify-complete.log`、`audit-before.json`、`audit-after.log`、`tinypool-compat.log`、`geojson-viewer.png`、`browser-summary.json`、`pixel-check.json`、`docs-flow.log`、`navigation-recovery-check.log` 与 `preview-server-check.json`。
