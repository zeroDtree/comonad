# 设置

设置保存在 Comonad 自己的文件中，而不是 VS Code 配置里：

| 作用域 | 存储位置 | 含义 |
| --- | --- | --- |
| **User** | `~/.comonad/settings.json` | 所有工作区的默认值 |
| **Workspace** | `<workspace>/.comonad/settings.json` | 仅当前工作区；provider 条目按 id 覆盖用户层 |
| **Session** | 当前聊天记录（`sessions/<id>.json`） | 仅当前聊天；在 User/Workspace 之上的稀疏覆盖 |

运行 **Comonad: Open Settings**，用顶部的 **Scope** 选择保存位置。
新面板在受信任的文件夹中默认选中 **Workspace**，其他情况下选中 **User**。
多根工作区使用第一个文件夹。只有工作区受信任时，面板才会读写工作区设置。
文件中的键名直接写成 `model`，无需前缀。

展开作用域下方的 **Compare values**，核对目标文件或聊天，比较当前页各项设置。
设置按 **User → Workspace → Session** 的顺序生效。假设 User 设为 Read，Workspace 设为 Edit，
本聊天设为 Plan，编辑 User 时看到的是 Read，**Next turn** 显示的则是 Plan。
**Inherit** 移除所选层的单项覆盖。选 **Session** 后，**Clear this chat’s settings overrides…**
会列出并清除指定聊天的全部设置覆盖，保留消息和文件。若确认期间切换了聊天，请核对新标题后重试。

**Session scope 只用于聊天行为相关设置**：`model`、`reasoningEffort`、`contextWindow`、
`contextForm`、`mode`、`approval`、`dangerousCommands`、`approvalResponse`、`network`、
`sandboxMode`、`workingDirectory`、`commandTimeout`、`commandTimeoutOverride`、`denyReadPaths`、
`planDirectory`、`budget`、`permissions`、`compactionHeadroom`、`compactionRetainPercent`。
在 Session 下，可在 **Agent**、**Policies** 和 **Models** 修改以上设置。共享页面仍可查看。
若要修改 provider、模型路由、MCP 服务器、工具、提示词、子代理、插件或显示设置，请切到 **User** 或 **Workspace**。

Provider 条目是例外：它们按 id 分层叠加。生效列表先取 user 层，再取 workspace 层；workspace 的同 id
条目原地覆盖，新 id 追加。`null` 表示在该 scope 禁用这个 provider。**没有内置 provider**：两层都为空时
就没有可运行的模型，必须先添加一个。Advanced JSON 编辑的是当前 scope 的原始层，不是生效列表；`{}`
表示该层没有 override。

聊天输入区控件和计划卡片的 **Build** 写入当前聊天的 **Session**。
新聊天继承文件中的默认值，Fork 复制源聊天的覆盖。
[配置向导](/zh/guide/models#添加-provider)在保存 provider 时可单独选择是否更改模型。
`/model` 选择当前聊天的模型，`/model default` 修改可继承的默认模型。

### 保存与查找设置

- 模型选择、显示和策略控件即时保存。正在运行的回合继续使用开始时的策略，更改从下一轮生效。
  切换工作模式会保留当前会话的工具定义。
- provider、MCP、模型路由、提示词和工具布局需点保存。在面板内离开有未保存修改的编辑器时，
  可选 **Save and continue**、**Discard changes** 或 **Keep editing**。
  保存失败时草稿会保留，保存期间新增的修改仍需再次保存。关闭或重载设置面板前请先保存。
- 用搜索可跳到具体控件，包括折叠组里的设置。各页会保留自己的滚动位置。聚焦作用域选择器后，可用方向键切换作用域。

本页列出你最可能修改的键。Settings 面板为每个控件提供说明；JSON 文件使用相同的键名。

## 模型

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `model` | `auto` | `auto` 优先选择密钥可用的本地模型，其次为本地列表首项。没有本地模型时使用工作区宿主。可直接指定 `local/<provider>[:<model>]` / `remote/<provider>[:<model>]`。裸 `provider[:model]` 表示远程 host。没有 provider 时 `auto` 不可运行 |
| `providers` | `{}` | **远程 host** 的 provider：`{ "deepseek": { "base": "…", "model": "deepseek-flash" } }`。workspace map 是按 id 的 override；`null` 在该 scope 禁用。`keyEnv`（`null` 表示清除）、`keySource`、路径、请求头、选项、重试与 `fallback` 链都在条目上。`"wire"` 钉死 provider 的某个 API family；否则由模型 catalog 的 family 选择。`"timeouts": { "connectMs", "idleMs", "progressMs" }` 覆盖存活时钟。Key 按 endpoint 存储：workspace key 覆盖同 endpoint 的 user key；workspace 没有 key 时回退 user key。本地 provider 使用下面的独立文件。见[模型](/zh/guide/models) |
| `modelRoutes` | 无 | 按用途的模型覆盖（`{compaction, softRoute, hook, dangerReview}`，每项为 scoped ref 或 `auto`）。`local/...` route 走本地 host；缺省使用聊天自己的模型 |
| `reasoningEffort` | `auto` | 可选 `auto`、`none`（支持关闭时）或可用的档位。模型实际使用其他档位时仍保留原偏好（`Max → High`）。Settings → Models 与聊天模型菜单都可以改 |
| `contextWindow` | `0` | 覆盖模型输入窗口；`0` 使用提供商。输入区的菜单提供模型声明的窗口以及它以下的固定档位。Settings → Models 与聊天模型菜单都可以改 |

> 在会话中途修改这个值（或某个 provider 的 `thinkingDisplay`）会让端点的 prompt cache 在下一轮
> 失效——换深度就要付一次 cache write。

### 模型事实从哪来

上下文窗口、输出上限、思考档位**不是在客户端手抄一份**，只要端点自己发布就用端点的。三层按**字段**合并，优先级从高到低：

1. `providers.<id>.models.<model>` —— 你在条目上写的覆盖。
2. 端点的模型列表 —— Anthropic 的 `/v1/models` 会返回窗口、输出上限、effort 档位和 thinking 类型；Gemini 的返回两个上限。
3. provider 定义里的内置表 —— 兜底，只补列表没说到的部分（以及压根不提供列表的端点）。

**缺失的字段等于"没说"**：端点只写了"支持思考"，不会抹掉表里列出的档位。端点与表不一致时端点优先，并把差异写进 `Comonad` 输出通道，而不是悄悄吞掉。

菜单会区分“尚不确定是否支持”和“明确没有可选档位”。
对于能力未确认的模型，菜单会标注哪些档位来自协议。只有支持关闭思考时才显示 **Off**。

旧版 `profiles` 数组和旧 per-profile key id 不会被读取或迁移；provider 条目只来自 `providers`，key 按 endpoint 存储。

本地 Provider 由 **Comonad Local** 在你自己电脑上的 `~/.comonad-local/settings.json` 配置，不出现在远程 settings 中。模型引用带 scope：
`local/<provider>[:<model>]` 或 `remote/<provider>[:<model>]`；裸 provider id 表示远程 host。

### Provider 预设

在 **Add provider…** 中选择预设，向导会在确认后创建 provider 条目。
完整表格见[模型](/zh/guide/models#预设)。

## 上下文压缩

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `compactionHeadroom` | `20000` | 距窗口填满还剩这么多 token 时触发摘要；每次模型请求前都会检查。`0` 关闭主动压缩。上限为窗口的一半 |
| `compactionRetainPercent` | `10` | 摘要后按窗口百分比保留原文；最新回合始终保留 |

## 聊天显示

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `displayForm` | `rendered` | 整个转录的 `rendered`、`token` 或 `raw` |
| `contextForm` | `rendered` | 聊天回传给模型的内容 |
| `toolCard` | `collapsed` | 工具卡初始为 `collapsed`、`preview` 或 `open` |
| `autoCollapseProcess` | `false` | 回复结束后，将思考和成功的工具调用折叠在正文上方的 **Process** 行下。需处理的调用和计划卡保持可见 |
| `promptFoldLines` | `10` | 长提示词折叠后保留的行数；**Show more** 展开其余部分。范围 3–40 |
| `chatWindow` | `false` | 在独立浮动窗口中打开聊天 |
| `excludeGitignoredFromReferences` | `true` | `@` 选择器与文件夹概览跳过工作区 `.gitignore` 匹配的文件和目录。显式 `@path` 仍会解析 |
| `excludeComonadFromReferences` | `true` | `@` 选择器与文件夹概览跳过工作区的 `.comonad` 目录 |
| `grepMaxHits` | `1000` | `grep_files` 默认最多返回的命中数；单次调用可用 `max` 覆盖。范围 50–5000 |

## 通知

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `questionNotification` | `true` | 提问等待回答且聊天面板关闭时，弹一条带 **Open Chat** 按钮的 VS Code 通知；无论是否通知，提问都会保持等待 |

## 策略与工作区

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `mode` | `sw` | Work mode：`chat`、`ro`、`sw`、`aw` 或 `plan`。模式是硬上限：有效能力集只能收窄它 |
| `approval` | `manual` | Tool approval policy：`manual`、`whitelist_accept`、`blacklist_reject`、`universal_accept`、`universal_reject` |
| `dangerousCommands` | `ask` | 危险命令确认的去向：`ask` 显示确认、`allow` 直接运行、`llm_review` 交给独立的一次性模型，模型拒绝或无法回答时回退给用户 |
| `approvalResponse` | `ask` | Approval response policy：`ask` 交给应答方并失败关闭；`never` 直接拒绝 |
| `network` | `false` | Network access policy：网络工具与 shell 内网络；回环仍可用 |
| `sandboxMode` | `workspace-write` | Sandbox mode：`workspace-read`（Workspace read）、`read-only`（Read only）、`workspace-write`（Workspace write）、`no-sandbox`（No sandbox）。没有 OS 沙箱时只有 No sandbox 生效 |
| `denyReadPaths` | `.env`、`**/.env` | 文件工具与沙箱拒绝读取的路径 |
| `scratchCleanup` | `on-open` | 启动时清理过期会话 scratch（`on-open`），或只由 `/clean` / 设置按钮手动清理（`manual`） |
| `scratchRetainDays` | `7` | scratch 树闲置多少天后清理；`0` 表示清理所有过期树 |
| `workingDirectory` | 工作区根目录 | 文件与 shell 工具的工作目录 |
| `planDirectory` | `.comonad/plans` | 计划文件的工作区相对目录 |
| `allowFullAccess` | `true` | 提供 Unrestricted 预设 |
| `commandTimeout` | `60` | shell 超时回退值（秒） |
| `commandTimeoutOverride` | `false` | 始终使用该值，忽略模型选择的超时 |
| `budget` | `{turns:0, tools:0, tokens:0, milliseconds:0}` | 主 Agent 的四维原生硬预算；`0` 表示无限制 |
| `budgetUsd` | `0` | 会话费用提醒上限（美元）；`0` 表示不提醒 |
| `subagentBudget` | `{turns:24, tools:100, tokens:0, milliseconds:0}` | `subagentBudgetMode: custom` 下的子 Agent 预算；角色或任务只能收紧各维度 |
| `subagentBudgetMode` | `inherit` | `inherit` 复制主 Agent 的四维上限；`custom` 使用 `subagentBudget` |
| `subagentConcurrency` | `4` | 所有聊天中活跃 worker/verifier 子级的全局上限；1..32 |
| `orchestrationMode` | `model` | `model`：编排器委派每一批；`auto`：运行时自行启动 ready 节点 |
| `backgroundNotifications` | `true` | 后台工作结算或暂停时，用运行时任务更新唤醒主 Agent；关闭则把更新留在 inbox，等下一轮用户回合 |
| `permissions` | `{allow:[], ask:[], deny:[]}` | 用户规则；见[安全](/zh/guide/safety#_3-用户规则) |
| `subagents` | `{}` | 子角色的逐角色授权：`files`（可跟踪文件工具）与 `test`（`run_shell_test`）。默认值来自角色表：`coder`、`tester`、`data-analyst`、`scientist` 两者都有；`technical-writer` 只有 files；`math-researcher` 只有 test；其它内置角色默认只读。 |

## 图

| 键 | 默认 | 用途 |
| --- | --- | --- |
| `graph` | 内置 `agent` 图 | Graph 插件的多图 Mermaid 源；空值使用内置图。在 User 或 Workspace 设置文件中设置。 |

每个回合只运行默认图；命名图仍可供插件通过 `ctx.graphs.get(id)` 使用。详见[图](/zh/guide/graphs)。

## 编排器与子 Agent

`subagents` 覆盖角色的默认授权：

```json
{
  "subagents": {
    "coder": { "files": true, "test": true },
    "tester": { "files": true, "test": true },
    "technical-writer": { "files": true },
    "my-writer": { "files": true }
  }
}
```

只读工具始终可用。
只有 `files` 和 `test` 两种授权。
策略继承、预算和 notification turn 见[安全](/zh/guide/safety#编排器与子-agent)与[编排](/zh/guide/orchestration)。
键本身在上面的策略表中。

## MCP

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `mcpServers` | `{}` | 服务器 id 到 `{ command, args, env }` 或 `{ url, headers }` 的映射。可选字段：`enabled`、`capability`、`writeTools`、`exclude`、`overrides`、`timeoutMs`。见[扩展](/zh/guide/extend#mcp) |

Workspace 的 `mcpServers` 会替换 User 的**整份列表**，设为 `{}` 时也一样。
若想从继承的列表开始编辑，点 **Copy User list to Workspace…**。写入工作区文件前，请检查草稿中的环境变量值和 HTTP 请求头。
**Use User server list** 可移除工作区覆盖。

使用表单修改一项设置时，**Advanced JSON** 中的额外字段会保留。
切换传输方式前，请核对将要移除的字段。若文件已保存但服务器启动失败，查看 **Running servers**，
点 **Reload** 重试当前生效的已保存列表。面板内未保存的编辑会保留。

## Skills

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `skills` | `true` | 在系统提示中放入 skill 元数据索引。它只门控索引：关掉后 `$name` 提及与 `skill` 工具仍然可用。要一并移除，在 `cordis.yml` 中关掉 `tools-skill` 或 `catalog` 行 |
| `instructions` | `true` | 把项目指令（`COMONAD.md`、`AGENTS.md`、`.comonad/instructions.md`）载入提示 |
| `memory` | `true` | 把 agent 自己的 `MEMORY.md` 载入提示 |

四个 skill 根固定，没有逐来源开关。见 [Skills](/zh/guide/skills)。

## 检查点

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `checkpoints` | `true` | 记录 agent 写过的每个文件 |

`checkpoints` 设置会记录文件工具写入。
关掉 `checkpoints` 插件行会连同服务和审查命令一起移除。
见[检查点](/zh/guide/checkpoints)。

## 审查

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `excludeComonadFromReview` | `true` | 工作区 `.comonad` 目录下的文件不出现在待处理列表、Review 标签页和 Keep All / Undo All 中。它们仍留在日志里保持待处理，关掉此开关即恢复；`Comonad: Review Changed File` 仍可显式打开单个文件。自定义到 `.comonad` 之外的 `planDirectory` 不会被隐藏 |

## 分词器

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `tokenizerDir` | 空 | 本地 tokenizer 目录（`src/tokenizers` 布局），用于随附的 tokenizer 文件；否则使用下载并缓存的 tokenizer |

Tokenizer 让上下文预算、压缩与 `/context` 的 token 计数保持精确。有公开 tokenizer 的模型会在首次使用时下载；OpenAI 系列使用 `tiktoken` 编码。

## 下一步

- [命令](/zh/reference/commands)
- [工具](/zh/reference/tools)
- [开发](/zh/development)
