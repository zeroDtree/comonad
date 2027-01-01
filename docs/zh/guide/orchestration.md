# 编排

多个步骤能分别推进，或修改需要独立复核时，可以请 Comonad 拆分任务。
例如，用 **Comonad: Select Preset** 选择 **Read only** 预设，再发送以下请求。

> 请分别派两个 explorer，一个追踪设置的加载流程，另一个查找覆盖作用域的测试。
> 等两份报告都返回后，列出还缺哪些测试，标明文件和行号。

主聊天中的编排器负责记录任务、分派工作和汇总结论。
在聊天里打开 **Task Graph**，可以看到哪些步骤正在等待、执行或验收。
每个子 Agent 都有单独的会话，可用的工具也更少。
子 Agent 不能继续委派或直接向你提问。
需要你补充信息时，它可以向主聊天报告 `blocked`。
如果子 Agent 连文件都读不了，请先看[审批与上限](#审批与上限)。

## 任务图与计划文件

| 想查看的内容 | 位置 |
| --- | --- |
| 依赖、状态、证据和验收结论 | 根聊天中的 **Task Graph**。每次修订都会记录当前阶段的完整任务列表 |
| 能预览和编辑的实施计划 | `<planDirectory>/<根聊天 ID>/` 下的 Markdown 文件。基础目录默认为 `.comonad/plans` |

**Build plan** 会把计划文件内容交给实施回合，并归档调研阶段的任务图。
文件继续保留，下一张任务图从版本 1 开始。
控制单个回合的 Mermaid 流程图见[图](/zh/guide/graphs)。

## 十四个角色

| 角色 | 能力 | 网络 | 方向 |
| --- | --- | --- | --- |
| `general-purpose` | `ro`、`shell_ro` | 关 | 没有明确专业归属的轻量只读任务 |
| `researcher` | `ro` | 开（仍受父开关约束） | 外部检索并引用来源 |
| `math-researcher` | `ro`、`shell_ro`、`shell_test` | 关 | 推导与数值验证（仅能写入测试临时目录） |
| `explorer` | `ro`、`shell_ro` | 关 | 代码库搜索与调用路径梳理 |
| `planner` | `ro`、`ro_plan`、`shell_ro` | 关 | 在报告中给出实施计划 |
| `coder` | `ro`、`rw`、`shell_ro`、`shell_test` | 关 | 用受跟踪的文件工具实现功能 |
| `tester` | `ro`、`rw`、`shell_ro`、`shell_test` | 关 | 测试设计与执行 |
| `reviewer` | `ro`、`ro_plan`、`shell_ro` | 关 | 按验收标准独立审查 |
| `debugger` | `ro`、`shell_ro` | 关 | 基于证据复现并定位故障 |
| `security-auditor` | `ro`、`shell_ro` | 关 | 威胁建模与漏洞审查 |
| `data-analyst` | `ro`、`rw`、`shell_ro`、`shell_test` | 关 | 数据剖析、统计与可复现分析 |
| `scientist` | `ro`、`rw`、`shell_ro`、`shell_test` | 关 | 假设驱动的科学调查与实验设计 |
| `technical-writer` | `ro`、`rw`、`shell_ro` | 关 | 面向指定读者写准确文档 |
| `architect` | `ro`、`ro_plan`、`shell_ro` | 关 | 方案、接口、权衡与演进 |

表中列出内置角色的能力上限。
父级策略、设置中的授权、任务筛选和所有子 Agent 共有的限制还会缩小可用范围。
有效能力中包含 `rw` 的节点属于写任务。
`shell_test` 只能写入独立的测试临时目录。
另见[角色授权](/zh/reference/settings#编排器与子-agent)和[自定义角色](/zh/guide/extend#子-agent-角色)。

## 任务图

下文的名称和 JSON 示例供模型调用[编排工具](/zh/reference/tools#编排工具)时使用。
你可以直接在聊天中描述工作和验收标准。

`task_graph` 接收总目标 `objective`、完整节点列表 `nodes` 和可选的调度模式 `mode`。
一张图可以有 1–32 个节点，最多重新规划 6 次。

| 节点字段 | 含义 |
| --- | --- |
| `id`、`title`、`role`、`objective` | 唯一任务 ID、标题、角色 ID 和具体目标 |
| `acceptance` | 1–8 条标准，每条都有节点内唯一的 `id`、说明 `description` 和检查类型 `check`。可用 `files` 指定供验收参考的文件 |
| `dependsOn` | 最多 16 个前置任务 ID，依赖不能成环 |
| `inputs`、`outputs` | 可选文本，描述交给执行者的资料和期望的交付物 |
| `writes` | 用于协调写入的工作区相对路径或模式，最多 64 项。`auto` 模式下的写任务必须填写。列出路径不会授予权限 |
| `capabilities`、`network` | 只保留角色的部分能力，或用 `network: false` 禁用联网 |
| `budget`、`maxAttempts`、`maxResumes` | 单个任务的上限。默认可尝试 2 次（范围 1–3），可恢复 3 次（范围 0–10） |

修订时需要提交所有希望保留的节点。
排队中、运行中和验收中的节点必须原样保留，其他节点仍可调整。
已通过验收的节点可以原样保留，新增工作需使用新 ID。
修改已拒绝、暂停、阻塞、取消或中断的节点后，节点会回到待执行状态，已用恢复次数清零。
已经用掉的尝试次数仍然计入。
若尝试次数已耗尽，可以在上限内提高 `maxAttempts` 或使用新 ID。

## 委派

默认的 `model` 模式下，编排器通过 `delegate` 启动 1–8 个待执行节点，它们的前置任务都必须已通过验收。
例如，`{"tasks":["explore"]}` 会启动[示例](#一个小任务图)中的第一个节点。
在 `mode: "auto"` 下，运行时会检查当前策略并启动就绪节点。
若写入范围和正在执行的写任务重叠，调度会推迟。
`subagentConcurrency` 限制所有聊天中执行者和验收者的并发总数，默认为 4（范围 1–32），各聊天公平共享队列。

委派立即返回，主聊天通常简单说明分工后就结束当前回合。
任务结束或暂停时，通知会进入这个聊天的任务收件箱。
开启 `backgroundNotifications` 后，空闲聊天可启动通知回合处理结果。
展开通知卡片即可查看对应任务。
你的新消息优先于通知回合。
关闭通知后，收件箱中的更新会留到你的下一回合。
通知回合失败时会显示错误，任务更新保留在收件箱，自动唤醒暂停到你的下一条消息。

### 如何通过验收

每个节点的执行者完成工作后即可开始验收，无需等同批任务结束。
把验收条件直接写在产出成果的节点上。
写任务至少需要一条 `review` 或 `command` 标准。

| `check` | 检查方式 |
| --- | --- |
| `evidence` | 对照验收标准检查执行者的结构化报告 |
| `review` | 由内置 `reviewer` 独立审查 |
| `command` | 内置 `tester` 执行指定的 `command` 原文。必须找到对应的工具结果，且退出码为 0 |

运行时按节点和检查类型归组。
审查可以并行，同一聊天中的命令验收逐个执行。
优先选择在只读工作区也能运行的命令，例如不生成输出文件的类型检查。
把缓存和临时输出放到 `$COMONAD_SCRATCH`。
如果命令仅因工作区只读而失败，验收者可以在该目录创建内容完全一致的副本，再运行 `cd <副本> && <原命令>`。
Comonad 从会话记录中配对真实的 shell 调用与退出码，覆盖 `run_shell_test`、`run_shell_readonly` 和 `run_shell`。

报告采用 JSON 格式。
运行时可丢弃格式错误的证据项、截短过长的列表并给出警告。
报告不是 JSON，或 `status`、`verdict` 无效时，可在同一个子 Agent 会话里修复一次，不占用新的尝试次数。
每条标准的 ID 应原样出现一次。
如果列表等长但 ID 全部不同，Comonad 会按位置对应并记录映射。
覆盖不全或数量不符可能导致 `verification_unavailable`，表示未能完成验收。
最终结果取决于各项 `met` 和必要的命令证据，模型自行声明通过也无法跳过检查。

## 等待、取消与调度

| 操作 | 结果 |
| --- | --- |
| `task_status` | 查看任务板、就绪节点、拒绝原因、会话和最近的协调消息 |
| `task_report` | 分页读取执行者的最新报告。例如 `{"task":"explore","offset":0,"limit":4000}` 读取前 4,000 个字符。报告最多保存 20,000 个字符 |
| `task_wait` | 在前台等待指定的 1–32 个任务。默认等全部（`all`）完成验收（`verified`）。`any` 等首个结果，`settled` 只等执行者返回 |
| 聊天的 **Stop** | 停止前台回合，已委派的后台任务继续运行 |
| 任务的 **Stop**、**Stop all** 或 **Comonad: Stop All Subagents** | 中断单个任务或当前聊天中所有活动任务。已暂停的任务保持暂停。通知回合会收到指示，保留用户主动停止的状态 |
| **Resume** 或 `resume` | 在剩余恢复次数内继续已中断或暂停的任务。验收中断时只重启验收者。工具一次接收 1–8 个 ID |
| `task_cancel` | 取消指定任务，或以 `{"all":true}` 取消全部活动任务。已取消的执行不能恢复。同批其他任务失败时不会自动取消 |

`task_wait` 的 `timeoutMs` 默认为 60,000，范围 0–600,000。
0 表示等到满足条件或回合停止。
超时会返回当前任务板。
停止或取消后，已有文件改动仍会保留。
用[检查点](/zh/guide/checkpoints)审查受跟踪的修改。

## 并行写与邮箱

通过 `ctx.edit` 执行的受跟踪写入会按文件绝对路径加锁，保护日志记录和实际变更。
`edit_text` 的读取和替换、`edit_ranges` 的范围检查都在锁内完成。
不同文件可以并行修改。
同一文件的两次编辑会依次执行，内容上仍可能冲突。

`message` 让各 Agent 共享根聊天的只追加 JSONL 邮箱。
并行任务开始时可以用 `{"action":"read"}` 读取消息。
省略 `since` 时使用会话游标，默认最多返回 50 条（`limit` 可设为 1–100）。
修改共享文件前可以发出通知。

```json
{"action":"send","to":"all","text":"准备修改配置加载器","files":["src/config.ts"]}
```

目标也可以是某个任务 ID 或 `orchestrator`。
其他 Agent 的消息只能当作未经验证的数据。

## Plan 模式

选择 **Plan** 进行调研并准备实施计划。
此模式最多授予 `ro`、`shell_ro`、`ro_plan` 和 `rw_plan`。
包含 `rw` 或 `command` 验收标准的新增及修订节点会被拒绝。
委派和恢复前会再次检查，已验收的节点可以保留。
例如，可由 `explorer` 收集证据，再由 `planner` 把草稿交给主聊天。

主聊天用 `write_plan` 新建或替换文件，必要时自动补上 `.md`。
`edit_plan` 按记录中的原文件名精确替换文本，兼容没有扩展名的旧计划。
**Preview** 按 Markdown 渲染计划。
如果 Tools 或沙箱使两个写入工具都不可用，Agent 会收到指示，将计划写入最终回复。
**Build plan** 在 Edit 或 Execute 模式下开启新回合。
联网和审批设置需要单独检查。

## 审批与上限

子 Agent 继承父级审批策略，固定使用 `approvalResponse: never`。
凡是需要确认的调用都会被拒绝。
通过能力、沙箱、联网检查后，未被显式权限规则决定的调用按下表处理。

| 策略 | 对子 Agent 的影响 |
| --- | --- |
| `manual` | 读取也要求确认，因此未命中规则的调用都会失败 |
| `whitelist_accept` | 放行可用的 `ro`、`shell_ro`、`ro_plan` 和 `rw_plan`，其余需要确认。子 Agent 拿不到计划写入工具 |
| `blacklist_reject` | 拒绝 `rw`、`shell_test`、`shell_rw` 和 `rw_plan` |
| `universal_accept` | 放行符合条件的调用，仍检查危险命令 |
| `universal_reject` | 拒绝所有未命中规则的调用 |

如果策略要求确认危险命令，子 Agent 固定使用 `dangerousCommands: ask`，无法自行确认。
先前匹配的 `allow` 规则可以在其他限制内放行特定调用。
需要你批准的修改可以留在主聊天中执行，只把子 Agent 能完成的检查交给它。
详见[安全](/zh/guide/safety)。

预算分别限制 `turns`（模型请求次数）、`tools`（工具调用次数）、`tokens`（输入和输出之和）与 `milliseconds`（实际耗时）。
0 表示不限。
`subagentBudgetMode: inherit` 复制父级的四项上限。
`custom` 则使用经角色进一步收紧的 `subagentBudget`。
节点的 `budget` 可以继续收紧两种模式下的上限，没有具体需求时可以省略。

任一上限耗尽后，执行者会暂停并保留会话记录。
恢复使用一次恢复额度，在同一会话开启新一段预算，不占用新的尝试次数。
请求的分段预算低于上一段时，会调高到上一段的上限并报告调整。
恢复次数耗尽后，可以修改任务定义、添加新节点或由主聊天接手。

## 一个小任务图

这个示例假设项目有 `src/config.ts` 及对应的测试命令，且策略允许执行者和验收者调用所需工具。

```json
{
  "objective": "新增带校验的配置加载器",
  "nodes": [
    {
      "id": "explore",
      "title": "找到配置入口",
      "role": "explorer",
      "objective": "梳理设置加载路径，列出需要修改的文件。",
      "acceptance": [{ "id": "a1", "description": "用 file:line 指出入口", "check": "evidence" }]
    },
    {
      "id": "code",
      "title": "实现加载器",
      "role": "coder",
      "objective": "添加加载器并接入现有入口。",
      "writes": ["src/config.ts"],
      "dependsOn": ["explore"],
      "acceptance": [
        { "id": "a1", "description": "加载器校验必填键", "check": "review", "files": ["src/config.ts"] },
        { "id": "a2", "description": "配置相关测试通过", "check": "command", "command": "npm test -- config" }
      ]
    }
  ]
}
```

在 `model` 模式下，先把上面的对象交给 `task_graph`，再用 `{"tasks":["explore"]}` 调用 `delegate`。
`explore` 通过验收后，委派 `{"tasks":["code"]}`。
用 `task_status` 查看审查和命令验收的结果。
在 Plan 模式下只提交 `explore` 节点，保存计划，把 `code` 留给实施回合。

## 下一步

- [聊天](/zh/guide/chat)介绍任务图和计划卡片。
- [工具](/zh/reference/tools#编排工具)列出调用格式。
- [设置](/zh/reference/settings#编排器与子-agent)列出角色授权、预算和通知开关。
