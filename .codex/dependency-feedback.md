# 依赖库问题自动反馈规范（emap）

## 生效与授权

每项任务开始前，从 `git rev-parse --show-toplevel` 返回的本仓库根目录完整读取本文件和公开的 [dependencies.toml](dependencies.toml)，按下文核对后读取同目录的本机文件 `dependencies.local.toml`。在开发、集成、调试、测试和功能实现的全过程主动执行。进入子目录不改变规则路径。上下文压缩后若规则已不可见，应重读；配置或依赖变化后应重新核验。

在用户已有授权范围内，通过现有 Linear MCP 向正确的依赖项目反馈有依据的 Bug、API 不足或能力需求，必要时追加新证据或补齐已确认的项目与仓库关联。本机 `feedback.authorization_scope` 记录原有授权范围。公开仓库、本地文件或工具可用性本身均不授予写权限。遵守当前用户指令和主机权限。复用代码导航、文档查询和测试规范及适用 Skills。

只读分析依赖源码；不改依赖仓库、`node_modules`、vendor，不生成或扩展依赖补丁。已有补丁是版本环境的一部分，需要注明，不在本流程中修改。不自动分配、启动或重跑其他 Agent；不使用 assignee、agent、squad、rerun、autopilot 等动作推动上游修复。反馈后继续本项目任务，必要时在当前项目的授权范围内做小范围绕行。不得因等待上游而停下独立工作。

这是任务内的主动行为规范，没有后台监控进程。发现漏洞时遵循本仓库 `SECURITY.md` 的私密报告途径；此处的普通 Issue 授权不覆盖公开披露或另行发送安全报告。

## 判断根因与目标

1. 先排除本项目调用、参数、配置、版本兼容、错误使用生命周期及已有 API 被遗漏等问题。阅读实际安装版本的类型、实现、官方文档和已有测试；文档查询遵循当前 Context7 规范。未经执行的推断要标为静态分析，不能写成已复现。
2. 对依赖 Bug 提供可独立复现的失败；对缺失能力描述具体场景、现有 API 为什么不足及验收条件。尚不清楚根因时继续缩小复现，不把猜测作为确定缺陷提交。
3. 通用渲染、几何编辑、CRS、数据处理和生命周期能力优先归属提供这些能力的底层库，避免在每个应用中复制实现。**本仓库本身就是 eMAP**：`@mapseekai/emap` 及 `packages/examples` 的 workspace 引用属于本项目，eMAP 核心或本地适配问题按当前任务处理并使用 emap 项目跟踪，不能虚构为外部依赖。
4. 按调用链区分引擎核心、本地 `src/integrations` / 插件适配和更下层依赖。例如 Worker 队列自身问题可能归 tasklane，EPSG 数据问题可能归 epsg-index，投影算法问题需区分实际调用的 mproj/proj4，渲染后端问题需区分 eMAP 与 luma.gl。仅因某包出现在栈中不足以归责。外部插件只有实际参与复现时才补入映射；本次没有安装的其他项目包不照搬进来。
5. 一个根因原则上只开一个 Issue。跨层问题在主根因 Issue 中说明各层责任并链接相关记录；只有独立、可验收的根因才分别开单。

## 依赖与绑定核验

两份 TOML 由 Agent 按以下规则合读，Codex 不自动合并。快照描述采集时的依赖，实际反馈前必须重新核验。

1. 公开的 `.codex/dependencies.toml` 保存依赖、workspace 包、版本证据和 GitHub 仓库信息。`workspace_packages` 与 `dependencies` 中的 `target` 指向该文件的 `targets.<名称>`。
2. 在仓库根目录用 `rtk proxy git check-ignore -v -- .codex/dependencies.local.toml` 确认命中忽略规则，并用 `rtk proxy git ls-files -- .codex/dependencies.local.toml` 确认没有输出。只读本机普通文件，不跟随符号链接。该文件保存 `linear` 工作区与团队、`coverage.binding_gap`、`feedback.authorization_scope` 和同名 `targets.<名称>` 的 Linear 字段、绑定状态与证据。
3. 按名称关联两边的目标，限定本机 `linear_repository_url` 与公开 `repository` 一致，再按下一节核验在线归属。绑定冲突、配置缺失或无法确认授权时，只继续排查和私有草稿留档，不写 Linear。新克隆或独立工作树需从可信本机配置恢复绑定并重验，不从公开仓库名、历史提交或相似项目推断私有 ID。
4. 补充真实的新依赖时，公开文件只更新依赖信息、仓库与路由键。所有工作区、团队、项目、资源标识、私有链接和绑定证据仅写本机文件。不得强制添加本机配置或反馈草稿到 Git。

- 每次反馈记录 manifest 范围、锁文件解析值、实际安装版本、触发调用者到该版本的依赖链及必要的 peer/patch 信息。使用 `rtk proxy pnpm list --recursive --depth Infinity --json`、`pnpm why <包名> --recursive`、锁文件及实际解析路径下的 `package.json` 交叉核对。实际安装目录优先于顶层包链接；同包多版本分别记录，不能把锁文件中的未安装平台可选包称为已运行版本。
- `@zwishing` / `@mapseekai` scope 和 GitHub owner 只是发现线索。核对已安装元数据、发布来源、GitHub 当前仓库 ID、重定向、fork 的 parent/source。例如 `@zwishing/epsg-index@3.0.0` 指向的旧地址已迁移到 `mapseekai/epsg-index`，其 parent 是 `derhuerst/epsg-index`，旧 homepage 不能用作提交目标。
- 未指定 `target` 的直接或间接依赖，先核对归属，再按下文查找并核验绑定。

## 核对 Linear 归属与查重

通过现有 Linear MCP 连接完成查询和提交。自有库的源码链接统一使用已核实的 GitHub 仓库 URL。以下工具名以连接中实际提供的 schema 为准。

1. 调用 `get_workspace`，确认返回 ID 与本机配置中的 `linear.workspace_id` 一致。用项目 UUID 调用 `get_project`，设置 `includeResources: true`。确认项目有效、包含映射中的团队，并核对项目里的仓库链接。提交时显式传入团队 UUID 和项目 UUID。
2. 用 `search` 分别查包名、API 名、错误原文和中英文根因关键词，传 `type: "issue"` 和 `includeArchived: true`。搜索按相关性返回线索。逐条对照项目、团队和根因，并检查跨项目或迁移前的相同问题。关键词命中和无命中都需要核实。
3. 用 `list_issues` 按项目完整分页。传 `project`（项目 UUID）和 `includeArchived: true`，省略 `query`、`state` 和时间过滤，覆盖开放、完成、取消及归档记录。在各页标题和正文用关键词查找，再按根因比较。`hasNextPage` 为真时将返回的 `cursor` 用于下一页。全部页可读、Issue UUID 无重复且 `hasNextPage` 为假才算遍历完成。错误、游标未推进、截断或权限不足时先缩小每页条数或重新读取。仍无法确认完整性时留草稿。多团队项目须检查整个项目，写入时显式指定已核实的团队。
4. 用 `get_issue` 核对候选的正文、项目和团队。需要读讨论时，用 `list_comments` 翻完相关页。相同根因复用原 Issue，即使它已关闭。仅在有新复现、新版本差异或新影响时加评论。记录已知 Multica 历史链接，避免把历史反馈当成本次新发现。
5. 创建前再用最终标题确认并发期间是否新增了同根因 Issue。创建或评论的结果不明确时，重新查目标项目、完整标题、来源提交、正文特征和时间范围。读回 Issue 或评论之后再决定是否能重试。仍不确定时保留待提交草稿。

本机工作区及团队已核验且有对应授权，但新依赖尚无目标时，先核验仓库归属，再用 `list_projects` 查找已有项目（含归档），读完分页并用 `get_project` 核对资源。确认缺失且归属明确时，可按原授权用 `save_project` 补齐必要的项目或仓库链接，并读回验证。保留项目已有资源。项目或链接写入结果不明时先查询确认。未知归属留档，避免投错团队或项目。

## 准备可交接的 Issue 正文

在本地忽略目录准备 UTF-8 的 `issue.md` 或 `comment.md`。保存经过脱敏的最小合成样本和必要日志，不上传凭据、token、连接串、私有业务数据或整份无关调试输出。源代码位置使用提交 SHA + 仓库相对路径 + 行号，未提交内容明确标记。

每份 Issue 至少包含以下信息，未知项写明未知及原因：

```markdown
# 问题 / 能力需求
类型：Bug / API 不足 / 功能缺失 / 通用能力
描述、用户影响、触发条件及严重程度：
归属理由：已排除的调用/配置/版本问题；核心/适配/底层的证据：

## 来源和环境
来源项目：emap，https://github.com/mapseekai/emap
来源提交 SHA / 分支；工作区 clean/dirty；相关修改已提交/未提交：
目标 GitHub 仓库（规范地址、fork/迁移关系）：
目标 Linear 工作区 ID、团队 UUID 和项目 UUID：
包名、声明范围、锁定版本、实际安装版本（可多个）及触发依赖链：
现有 patch/override；OS/架构、Node/pnpm、浏览器/DPR/GPU/Worker 等相关环境：

## 最小复现或需求场景
前置条件和最小数据；步骤/命令；现有 API 的限制：
实际结果；精确错误/日志；已执行的测试及结果：
源码 / 测试文件:行号；未执行验证及原因（静态推断单独注明）：

## 预期和验收
预期行为或具体 API 能力：
其他 Agent 可验证的验收条件及回归边界：

## 查重与本项目进展
查询时间、关键词、Linear 工作区、团队、项目及完整分页核对：
候选/相关 Issue ID 和已核实链接；复用或排除原因：
本项目绕行方案、约束、当前阻塞点和可继续工作：
```

## 通过 Linear MCP 提交与读回

确认归属、正文和查重结果后，完整读取已审阅的 UTF-8 草稿。将文件内容原样传入 MCP 字符串，保留实际换行和反斜杠。

- 新建用 `save_issue`，传 `team`（团队 UUID）、`project`（项目 UUID）、`title` 和 `description`（`issue.md` 内容）。复用适用的已有标签，省略 `assignee`、`delegate`、`parentId` 和自动派工模板。
- 评论前用 `get_issue` 核对归属。用 `save_comment` 传 `issueId` 和 `body`（`comment.md` 内容）。只补充新增证据，避免提及 Agent 或改变状态。
- 写入后用 `get_issue` 或 `list_comments` 读回。核对 `projectId`、`teamId`、正文和本次结果。记录 Linear Issue 的公开标识、UUID 和工具返回的 URL。向用户报告已核实的标识和链接，链接缺失时注明。

## 失败留档与继续开发

旧待提交草稿保留原路径。重试前按当前 Linear 映射核对历史提交状态，再重新查重。

网络、认证、权限、查重或目标绑定失败时，在仓库已忽略的 `.agent/dependency-feedback/pending/` 保存完整 UTF-8 草稿（文件名建议 UTC 时间 + 包名 + 简短主题）。先用 `git check-ignore -v` 核验目录仍被忽略；不要为此改 `.gitignore`。若目录不再被忽略/不可写，使用主机允许的临时目录并在任务报告说明实际路径。

在草稿附录记录失败时间、脱敏 MCP 工具名和错误、已完成查重证据、目标映射/具体缺口、是否处于“创建结果未知”、可能的 identifier 及下一步；完整待提交正文不能仅留一句摘要。报告阻塞并继续独立工作，不改凭据、扩大权限、安装替代工具或新建 HTTP 客户端来绕过失败。

后续任务开始时检查 pending，只在相关且可安全推进时重试；必须重新核验依赖、绑定并重新查重，不能复用旧“无重复”结论。成功后记录真实 ID/链接/回读结果，将该草稿移到同一忽略目录下的 `submitted/`，避免再提交。没有真实问题时不创建演示或验证 Issue。

## 启用、维护与验证边界

- 在当前项目根目录或其子目录新开 Codex 项目会话即可加载入口；已运行会话不能据此假定热更新。项目必须处于受信任状态，本规则不更改信任、权限、模型、凭据或全局配置。
- [官方配置参考](https://learn.chatgpt.com/docs/config-file/config-reference) 将 `developer_instructions` 定义为额外 developer 指令。[配置优先级](https://learn.chatgpt.com/docs/config-file/config-basic) 说明可信项目 `.codex/config.toml` 的加载和子目录覆盖。入口是 TOML 字符串中的阅读指令，Markdown 路径不是 TOML include；不使用替换内置指令的 `model_instructions_file`。
- 本次初始项目没有 `developer_instructions`。以后新增规则要合并到现有字符串，保留其他键。更近的子目录配置、命令行覆盖或同名上层规则可能改变有效内容；不能假定跨层字符串自动拼接。
- 变更 manifest/锁文件、升级依赖、迁移仓库或调整 Linear 绑定后，分别更新公开依赖快照和本机绑定的对应字段与核验日期。扫描直接及间接依赖的 scope 和仓库 owner；区分未安装的 optional 包、workspace、外部插件及已有补丁。映射中未绑定的第三方依赖在实际问题出现时先补齐已确认路由。
- 在根目录和 `packages/examples` 分别运行 `codex debug prompt-input`，检查 JSON 的 `developer` 消息是否包含规范、公开快照和本机绑定三个相对路径。只输出校验结论，不转存整份提示。该命令不调用模型，不会自动读取入口指向的文件，也不测试在线 Issue 写入；`--strict-config` 当前不支持 `codex debug`，不要组合使用。
- **入口已注入 ≠ 模型已实际读取并执行规则**。要验证后者，应在新项目会话中观察读取规范、公开快照和本机绑定的工具记录及具体任务里的归属/查重/留档行为；不为验证启动上游 Agent 或创建无意义 Issue。

```sh
# 从 emap 根目录执行；不使用 -c 覆盖来伪造加载成功：
rtk proxy codex debug prompt-input
# 在 packages/examples 作为当前目录执行同一命令。
```

[Linear MCP 文档](https://linear.app/docs/mcp)
