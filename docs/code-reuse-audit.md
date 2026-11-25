# Ponytail 复用、类型边界与命名排查

## 范围与判断标准

本轮审查浏览器端 emap 的源码职责、共享规则、测试工具与文件命名。分析前提按单个浏览器工作区、大规模矢量或栅格数据、异步 Worker 以及可撤销编辑设计，不套用服务端数据库或微服务架构。

审查沿用官方 [Ponytail](https://github.com/DietrichGebert/ponytail/blob/main/skills/ponytail/SKILL.md)、[audit](https://github.com/DietrichGebert/ponytail/blob/main/skills/ponytail-audit/SKILL.md) 与 [review](https://github.com/DietrichGebert/ponytail/blob/main/skills/ponytail-review/SKILL.md) 的判断顺序：先确保正确、安全与可测试性，再减少重复。本次未全局安装插件，也未新增项目依赖。

本次属于按风险深入的审查，不代表每行源码都已经过形式化正确性证明。工作流程先通过 GitNexus 查找职责归属与调用链，再对照源码、文本引用和可执行反例进行核实；图分析中标注为 `UNKNOWN` 的节点不作为“未使用”的证据。

## 五轮对抗流程

| 回合 | 工作 | 反向检查 |
| --- | --- | --- |
| 1. 独立盘点 | 分别检查 `domain`、`engine`、`runtime`、`integrations`、工具链及目录命名，并用 TypeScript AST 查找完全相同的函数体 | 区分真正重复的业务规则与仅在生命周期形态上相似的代码 |
| 2. 候选反证 | 独立核查兼容性、公开参数契约、错误消息、通配符、取消原因和稀疏路径 | 撤回不能成立的布局漏检和字段语法统一建议 |
| 3. 先复现再实施 | 新增失败回归用例，随后修正校验规则、抽取路径吸附逻辑并整理测试工具 | 保留空列表处理、取消原因传递、距离阈值和原有操作策略 |
| 4. 独立反向审查 | 审查已修改的代码及其关联调用方，而不局限于查看 diff | 对抗取消时序、错误优先级、几何边界与迁移遗漏 |
| 5. 整体验证 | 合并改动后复查引用、类型、架构、构建和完整测试集 | 确认组合修改未引入新边界问题或公开 API 漂移 |

最终检查结果记录在文末。

## 已确认并修正的问题

### 1. 可选字段列表的错误类型绕过了共享校验

原有的共享校验在调用 `Array.isArray()` 前读取了 `.length`，这会把 `''` 和 `{ length: 0 }` 当作合法空列表；带有 getter 的对象还可能在类型判断前触发 getter 执行。此外，部分操作在调用校验器前先判断了非空长度，导致错误类型完全跳过校验，最终以“未指定字段”的方式继续执行命令。

我们在现有的 [`validateFieldList`](../src/engine/map/ops/_fields.ts#L14) 中统一了修复逻辑：

- 输入参数类型收窄为 `unknown`，依次处理原先允许的 nullish 值、检查数组类型以及逐项检查元素。
- `dissolve`、`divide`、`join` 和 `union` 在原有校验位置始终调用共享规则，不再借助真假值或长度判断跳过校验。
- 保留 `source`、`target`、`divider`、表达式许可与互斥参数的原有错误优先级。
- `undefined`、`null` 和 `[]` 仍表示未指定字段；空结果依旧不写入命令选项。
- 保持字段名语法不变，也不改动 `filterFields` 的 `'*'` 选择器。

复现与回归用例见 [`_fields.test.ts`](../src/engine/map/ops/_fields.test.ts#L4) 和 [`field-validation.test.ts`](../test/integration/operations/field-validation.test.ts#L14)。在旧实现上运行新增用例时有 8 项失败，证明测试能够复现该缺陷。

### 2. 取消等待未保留显式的 `null` 原因，MapLibre 重复实现等待

`AbortController.abort(null)` 属于合法调用。原共享 helper 使用 `??` 替换原因，导致调用方收到新建的 `AbortError` 而非 `null`。

[`awaitWithSignal`](../src/shared/await-with-signal.ts#L16) 现在仅在原因为 `undefined` 时回退，从而保留 `null`、`false` 和 `0` 等显式值；取消后清空 settlement cell 并移除监听器的机制保持不变。新增的 `null` 回归用例在旧 helper 上失败，原 MapLibre 的三阶段 `null` 行为也先通过测试锁定。

[`loadMapLibreStyle`](../src/integrations/maplibre/maplibre-overlay-style.ts#L186) 的 transform、fetch 与 JSON 三个阶段已改用现有 helper，不再各自通过 `Promise.race` 等待手写的中断 Promise。内部 controller、超时控制、Fetch signal 传递、外部原因转发以及原有错误消息转换逻辑均予以保留。

这项改动未做浏览器 heap 或 GC 测量。可取消消费者不再被 producer reaction 引用的判断基于原有的 detachable-cell 结构及代码审查，监听器余额测试不等同于堆内存证明。

### 3. `split` 与 `reshape` 的路径几何规则重复维护

两处实现的弧数据完整性校验完全相同，路径 arc ID 收集以及顶点和边吸附逻辑也存在重复维护。我们将这部分逻辑抽取到内部模块 [`path-snap.ts`](../src/engine/core/handlers/path-snap.ts#L13)，供 [reshape](../src/engine/core/handlers/reshape-feature.ts#L137) 与 [split](../src/engine/core/handlers/split-feature.ts#L201) 共同调用。抽取范围仅限稳定的几何规则，不合并 Handler、选择上下文或生命周期管理。

本次抽取保留了以下行为差异：

- `split` 先检查选中要素的几何类型与 segment API，缺少条件时禁止吸附。
- `reshape` 在未选中要素时也可画线，缺少 segment API 时仍支持顶点吸附。
- 距离相等时顶点吸附优先，距离阈值保持严格小于判定；同时继续校验反向 arc、有限坐标和数组边界。
- ring 与 part 的单选及仅顶点吸附策略维持原样，未因提取逻辑而被收紧。

### 4. 共享测试工具的职责和位置不一致

我们将仅供测试使用的 helper 集中迁移至现有的 `test/utils/` 目录，保持导出符号与实现不变：

| 原路径 | 新路径 |
| --- | --- |
| `src/integrations/arrow/test-utils.ts` | [`test/utils/arrow.ts`](../test/utils/arrow.ts#L1) |
| `src/engine/map/ops/_test-helpers.ts` | [`test/utils/map-ops.ts`](../test/utils/map-ops.ts#L1) |
| `test/helpers/tasklane-worker.ts` | [`test/utils/tasklane-worker.ts`](../test/utils/tasklane-worker.ts#L1) |

这一调整避免了在浏览器生产源码目录中存放 Node 文件读取测试工具，也消除了分别在 `helpers` 和 `utils` 中查找同类测试支持的成本。现有构建从公开入口生成声明文件，未发现这些 helper 进入发布产物，因此本次迁移属于结构整理，而非修复已发生的 bundle 泄露。所有 colocated 单元测试均保持原位。

我们同步更新了 38 个引用文件。独立审查确认这些 helper 除 import 路径及格式外内容不变，且无公开 export、配置、动态路径或旧 import 残留。

## 反证后没有机械修改的候选

| 候选 | 不直接合并的原因 |
| --- | --- |
| `filterFields` 套用普通字段名校验 | 公开接口支持 `['*']`，普通 validator 会拒绝 `'*'` 并破坏合法选择器 |
| `rename` 与 `data-fill` 直接收紧为同一套字段语法 | 公开参数已有不同约束，且不应将语法差异夸大成已证实的 CLI 注入 |
| 测试布局的复合后缀漏检 | `.integration.test.ts` 无配对实现时会失败；若有配对实现，`.integration.ts` 本身会被现有规则拒绝，实测推翻了初判 |
| GeoPackage 直接改用通用输入上限断言 | 配置已实现统一校验；直接替换会改变现有错误消息，没必要仅为了两处比较增加可配置消息层 |
| TypeDoc 与 checker 直接共用 front matter 解析 | 重复键在两者中分别取首值与末值，畸形列表的行为也不同，不能将相似代码当成同一契约 |
| 合并所有 Worker client | 协议格式、资源所有权和结果提交策略各不相同 |
| 合并单源与多源编辑 runner | 多源操作需要不同的锁定机制、原子回滚和验证范围 |
| 全仓替换 `any` 或抽象所有 Provider | 第三方及 Worker 边界已有明确 lint 例外，不应靠将断言转移到调用点来制造类型安全的表象 |

以上均为经反证推翻或确认不宜直接合并的候选项，不代表已修复的缺陷。本次排查也未向外部 issue 系统写入数据。

## 文件夹、文件与 TypeScript 命名结论

TypeScript 官方的 [coding guidelines](https://github.com/microsoft/TypeScript/wiki/Coding-guidelines) 是编译器项目自身的约定，并非要求所有 TypeScript 应用采用统一文件名的语言标准。本项目仍以既有规则和公开路径兼容性为准：

- 保留 `domain`、`engine`、`runtime`、`integrations`、`ui`、`shared` 六个职责区。
- 普通模块和目录延续清晰的 `kebab-case`；类型使用 `PascalCase`，函数和局部变量使用 `camelCase`。
- 保留 `index.ts` 入口、`.d.ts` 声明以及内部 `_*.ts` 分组习惯，不做纯风格偏好的改名。
- 共享测试工具按能力命名并放入 `test/utils/`；单元测试继续与实现同名、同目录，仅追加 `.test` 后缀。
- 保留 Playwright 的 `.spec.mjs` 和类型契约的 `.test-d.ts`，避免混淆各测试套件的职责。
- 保留 Docusaurus 的 `MDXComponents/A/index.tsx` 等框架约定路径，以及包的公开子路径和文档 URL。
- 不单纯因为文件长度而拆分文件，只在职责确实不同或多处随同一原因变化的规则重复时才进行提取。
- 不将 class 私有字段、第三方字段或序列化字段的大范围改名当作“标准 TS”优化。

对 `src/`、`test/` 和 `scripts/` 进行只读命名盘点后，未发现大小写不敏感的路径冲突；`src/` 下的普通 TypeScript 文件与目录均符合现有命名惯例。本次未为此盘点新增独立命名框架或门禁。

## 验证记录

基线阶段运行并通过了 `pnpm run typecheck`、`pnpm run test-layout:check`、`pnpm run architecture:check`、`pnpm run lint`、`pnpm run build` 和 `pnpm run test:run`。基线完整测试结果为 316 个文件通过、1 个文件跳过，共 4473 项通过、56 项跳过。

最终改动合并后，我们在父工作区完成了以下验证：

| 命令 | 结果 |
| --- | --- |
| `pnpm run typecheck` | 通过 |
| `pnpm run typecheck:tests` | 通过 |
| `pnpm run typecheck:contracts` | 通过 |
| `pnpm run test-layout:check` | 通过，241 个 colocated 单测 |
| `pnpm run architecture:check` | 通过，534 个模块，无 runtime cycles |
| `pnpm run api:check-surface` | 通过，根入口和全部公开子入口通过检查 |
| `pnpm run capabilities:check` | 通过，生成 schema 无漂移 |
| `pnpm run lint` | 通过，包含 Biome 和类型感知 ESLint |
| `pnpm run format:check` | 通过 |
| `pnpm run build` | 通过，全部 Rollup entry、声明和 MSDF worker |
| `pnpm run bundle:smoke` | 通过，11 个必需文件、36 个 export targets |
| `pnpm run test:run` | 318 个文件通过、1 个文件跳过；4526 项通过、56 项跳过 |
| `pnpm run test:duckdb` | 显式启用 DuckDB-Wasm 集成，21 个文件、466 项全部通过 |
| `git diff --check` | 通过 |

并发阶段曾有部分 `typecheck`、`build` 和测试任务超时，之后通过串行重跑全部完成，未放宽任何测试用例的 timeout 限制。格式检查发现迁移后的一个较长 import 语句需要换行，已修正并重跑通过。我们未隐藏失败结果，也未将超时计为通过。

独立反向审查还执行了 46 项取消时序检查和 69 项字段边界检查，均已通过。这些属于基于源码的临时验证，不计入持久化测试数量。第 5 轮审查另行运行了 6 个路径相关测试文件（90 项全部通过），并核对了 helper 迁移的引用解析与实现一致性。

最终我们重新建立了当前工作区的 GitNexus 索引，并运行了 `detect-changes --scope all --limit 2000`。为使工具识别未跟踪的新文件，操作使用了 scratch 目录中的临时 Git index，未改动工作区真实 index。检测结果映射到 57 个文件、56 个符号和 4 条执行流，风险等级为 MEDIUM，未报告 partial 或 truncated。需要注意，索引器本身仍存在默认执行流数量及动态派发的覆盖边界，图分析不能替代全树引用核对和测试证据。

本次未运行真实浏览器或 GPU 交互、heap 与 GC 测量、性能基准、`pnpm run docs:verify` 以及完整发布门禁 `pnpm run release:verify`。本轮未修改产品文档、公开 API 或示例，仅新增了本份排查报告，也未执行 commit、共享分支合并、推送或发布操作。

依赖安装过程中出现了 `apache-arrow` 的 `arrow2csv` bin 缺失提示。本轮未测试该 CLI，也未修改依赖或锁文件；可通过 `pnpm install --frozen-lockfile` 复现该提示。相关 Arrow 库和 DuckDB-Wasm 测试均已通过，但不能据此推论该 CLI 可用。当前工作区未接入 Multica，也未获得对外写 issue 的授权，因此仅在此记录该外部依赖提醒。
