# 设置

在 VS Code 中运行 **Comonad: Open Settings**，修改前先确认 **Scope** 指向哪里。
首次接入模型请看[添加 provider](/zh/guide/models#添加-provider)，终端选项见 [CLI 指南](/zh/guide/cli)。

## 选择作用域

| 作用域 | 位置 | 生效范围 |
| --- | --- | --- |
| **User** | 工作区宿主上的 `~/.comonad/settings.json` | 这台宿主上各工作区的默认值 |
| **Workspace** | `<workspace>/.comonad/settings.json` | 受信任工作区的第一个文件夹 |
| **Session** | 当前聊天的 `sessions/<id>.json` 记录 | 仅当前聊天的单独设置 |

新设置面板在受信任的文件夹中通常选中 **Workspace**，其他情况下选中 **User**。
只有工作区受信任时才会读写工作区设置。
远程窗口里的工作区宿主可能是另一台机器。
**Comonad Local** 的模型服务单独保存在客户端的 `~/.comonad-local/settings.json`。
如果宿主设置了 `COMONAD_HOME`，该宿主会用它代替 `~` 作为 Comonad 个人目录的起点。

展开 **Compare values** 可以对比选中层的值和 **Next turn** 将使用的值。
设置按 **User → Workspace → Session** 依次覆盖。
例如三层依次设为 Read、Edit 和 Plan，编辑 User 时看到的是 Read，当前聊天仍使用 Plan。
**Inherit** 会移除当前层的单项覆盖。
在 Session 中选择 **Clear this chat’s settings overrides…**，确认列出的设置后即可清除全部会话覆盖，消息和文件仍会保留。
确认期间如果切换了聊天，重试前请先核对新标题。

**Session** 支持在 **Agent**、**Policies** 和 **Models** 页面修改以下键。

| 分组 | 键 |
| --- | --- |
| 模型与上下文 | `model`、`reasoningEffort`、`contextWindow`、`contextForm`、`compactionHeadroom`、`compactionRetainPercent` |
| 权限 | `mode`、`approval`、`dangerousCommands`、`approvalResponse`、`network`、`sandboxMode`、`permissions`、`denyReadPaths` |
| 执行 | `workingDirectory`、`planDirectory`、`commandTimeout`、`commandTimeoutOverride`、`budget` |

聊天输入区的控件和计划卡片的 **Build plan** 将选项写入 Session。
新聊天继承设置文件中的默认值，分支会复制源会话的单独设置。
用 `/model` 修改当前聊天的模型，用 `/model default` 修改可继承的默认模型。
在 Session 中可以查看模型服务、显示选项等共享设置。
要修改它们，请切到 **User** 或 **Workspace**。

### 保存与查找设置

在面板中搜索可直接定位折叠组里的控件。
各页会保留自己的滚动位置。
焦点在作用域选择器上时，可以用方向键切换作用域。

模型选择、显示和策略控件即时保存。
当前回合沿用开始时的策略，新值从下一回合生效。
切换工作模式会保留发送给模型的工具定义。
模型服务、MCP、路由、提示词和工具编辑器需要手动保存。
在面板内离开有未保存修改的编辑器时，可选 **Save and continue**、**Discard changes** 或 **Keep editing**。
保存失败后草稿仍会保留。
保存期间新增的修改需要再次保存，关闭或重新加载面板前也请先保存。

### 直接编辑设置文件

在 Comonad 自己的设置文件中使用 JSON 对象，键名无需前缀。
例如，将下列字段合并到已有对象中，即可设置只读默认值并保留现有的模型服务。

```json
{
  "mode": "ro",
  "sandboxMode": "workspace-read",
  "network": false
}
```

在聊天中执行 `/permissions` 可核对下一回合的权限。
遇到无效 JSON 时，Comonad 会把这一层当作空配置，记录错误，并在替换前备份出错的文件。
可先用 **Comonad: Show Log** 查看原因并修复文件，再保存其他修改。

## 模型

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `model` | `auto` | 优先选择凭据可用的本地模型，其次是本地列表首项，最后使用工作区宿主。可写 `local/<provider>[:<model>]` 或 `remote/<provider>[:<model>]`。省略前缀时使用工作区宿主 |
| `providers` | `{}` | 工作区宿主上的模型服务，按实例 ID 存储。每项都需要 `base` 和 `model`。将某个 ID 设为 `null` 可禁用它 |
| `modelRoutes` | `{}` | 按用途指定模型引用或 `auto`，可用键为 `compaction`、`softRoute`、`hook`、`dangerReview`。未设置的用途沿用聊天模型 |
| `reasoningEffort` | `auto` | 沿用服务默认值，或选模型支持的档位。支持关闭时可用 `none`。模型临时调整实际档位时保留原偏好 |
| `contextWindow` | `0` | 覆盖输入窗口的 token 数。0 使用模型窗口。设置与聊天模型菜单都可修改窗口和推理档位 |

Comonad 内置了服务预设，首次使用时需要自行添加服务。
工作区宿主从 User 开始按 ID 合并 `providers`。
Workspace 的同名条目会原位替换整个条目，新 ID 追加到列表末尾。
在 **Advanced JSON** 中写入 `{}` 可清除当前层的覆盖。
每层最多读取 64 个条目。
默认按键名查找服务定义，也可以用 `provider` 单独指定。

`keyEnv` 指定环境变量名，`null` 清空列表，`keySource` 指定凭据来源偏好。
已保存的密钥按端点区分。
同一端点优先使用 Workspace 密钥，缺失时回退到 User 密钥。
旧版 `profiles` 及其密钥不会自动迁移。
路径、请求头、选项、重试、`fallback` 和 `timeouts`（`connectMs`、`idleMs`、`progressMs`）都在条目中配置。
如果按模型目录选择的协议不适用，可用 `wire` 固定协议。
详见[模型](/zh/guide/models)。

### 模型事实从哪来

Comonad 按以下优先级逐个字段查找模型信息。

1. 你在 `providers.<id>.models.<model>` 中写入的覆盖。
2. 端点提供的模型信息，例如上下文窗口、输出上限和可用推理档位。
3. 服务定义中的内置备用表。

缺失的字段会从下一层补齐。
例如，端点只说明支持推理时，备用表中的档位名称会保留。
端点与备用表冲突时，端点优先，Comonad 会在输出通道中记录差异。
未确认的模型会标出根据协议推测的档位，只有明确支持关闭推理时才显示 **Off**。
更改推理选项可能影响提示词缓存复用，具体取决于端点。

### Provider 预设

在 **Add provider…** 中选择预设，向导会在确认后创建模型服务条目。
完整表格见[模型](/zh/guide/models#预设)。

## 上下文压缩

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `compactionHeadroom` | `20000` | 请求前检查剩余 token，少于阈值时生成摘要。范围 0–2,000,000，实际阈值最多为窗口的一半。0 关闭主动压缩 |
| `compactionRetainPercent` | `10` | 摘要后按窗口百分比保留原文，范围 5–80。最新回合始终保留 |

## 聊天显示

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `displayForm` | `rendered` | 聊天记录的显示方式，可选 `rendered`、`token` 或 `raw` |
| `contextForm` | `rendered` | 从上述三种形式中选择回传给模型的形式 |
| `toolCard` | `collapsed` | 工具卡初始为 `collapsed`、`preview` 或 `open` |
| `autoCollapseProcess` | `false` | 回复结束后，将思考和成功的工具调用折叠在正文上方的 **Process** 行下。需处理的调用和计划卡保持可见 |
| `promptFoldLines` | `10` | 长提示词折叠后保留的行数。**Show more** 展开其余部分。范围 3–40 |
| `chatWindow` | `false` | 在独立浮动窗口中打开聊天 |
| `excludeGitignoredFromReferences` | `true` | `@` 选择器与文件夹概览跳过工作区 `.gitignore` 匹配的文件和目录。显式 `@path` 仍会解析 |
| `excludeComonadFromReferences` | `true` | `@` 选择器与文件夹概览跳过工作区的 `.comonad` 目录 |
| `grepMaxHits` | `1000` | `grep_files` 默认最多返回的命中数。单次调用可用 `max` 覆盖。范围 50–5000 |

## 通知

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `questionNotification` | `true` | 提问等待回答且聊天面板关闭时，弹一条带 **Open Chat** 按钮的 VS Code 通知。无论是否通知，提问都会保持等待 |

## 策略与工作区

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `mode` | `sw` | 可选 `chat`（聊天）、`ro`（读取）、`sw`（编辑）、`aw`（执行）、`plan`（计划）。文件中无法识别的模式回退到 `ro` |
| `approval` | `manual` | 没有匹配规则时使用的审批策略，可选 `manual`、`whitelist_accept`、`blacklist_reject`、`universal_accept` 或 `universal_reject` |
| `dangerousCommands` | `ask` | 审批策略标记危险命令时，`ask` 请求确认，`allow` 放行，`llm_review` 先由独立模型复核，未通过时再请求确认 |
| `approvalResponse` | `ask` | `ask` 请求应答，无法获取应答时拒绝。`never` 拒绝所有需要确认的请求 |
| `network` | `false` | 控制网络工具和沙箱内命令的联网权限。回环地址仍可用 |
| `sandboxMode` | `workspace-write` | 下表列出五种读写范围 |
| `denyReadPaths` | `.env`、`**/.env` | 文件工具与沙箱拒绝读取的路径 |
| `scratchCleanup` | `on-open` | 启动时清理过期临时目录。选 `manual` 后仅用 `/clean` 或设置按钮清理 |
| `scratchRetainDays` | `7` | 临时目录闲置后的保留天数，范围 0–365。0 清理所有过期目录 |
| `workingDirectory` | 工作区根目录 | 文件与 shell 工具的工作目录 |
| `planDirectory` | `.comonad/plans` | 计划文件的工作区相对目录 |
| `allowFullAccess` | `true` | 提供 Unrestricted 预设 |
| `commandTimeout` | `60` | shell 超时回退值（秒） |
| `commandTimeoutOverride` | `false` | 始终使用该值，忽略模型选择的超时 |
| `budget` | `{"turns":0, "tools":0, "tokens":0, "milliseconds":0}` | 根回合的模型请求次数、工具调用次数、token 数和耗时各有独立上限，0 表示无限制 |
| `budgetUsd` | `0` | 会话费用提醒阈值，单位为美元。0 关闭提醒 |
| `permissions` | `{"allow":[], "ask":[], "deny":[]}` | 按 deny、ask、allow 的优先级匹配用户规则，再看审批策略 |

### 沙箱模式

| 值 | 读取范围 | 写入范围 |
| --- | --- | --- |
| `workspace-read` | 工作区和系统运行环境 | 不可写 |
| `read-only` | 任意可读路径 | 不可写 |
| `workspace-only` | 工作区和系统运行环境 | 工作区 |
| `workspace-write` | 任意可读路径 | 工作区 |
| `no-sandbox` | 无沙箱路径限制 | 无沙箱路径限制 |

工具能力、文件工具的禁止读取路径等其他检查仍然生效。
编辑器宿主没有操作系统沙箱时，只有 `no-sandbox` 生效。
只读 shell 和仅限临时目录的测试仍需要操作系统沙箱。
在 `blacklist_reject` 下，若前面的规则没有决定结果，`rw`、`shell_test`、`shell_rw` 和 `rw_plan` 调用都会被拒绝。
规则与审批详见[安全](/zh/guide/safety)。

## 图

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `graph` | 内置 `agent` 图 | 指定一个或多个流程图的 Mermaid 源码。空值使用内置图。在 User 或 Workspace 设置文件中修改 |

每个回合只运行默认图。
插件可以通过 `ctx.graphs.get(id)` 获取其他命名图。
详见[图](/zh/guide/graphs)。

## 编排器与子 Agent

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `subagents` | `{}` | 按角色覆盖内置授权 |
| `subagentBudgetMode` | `inherit` | `inherit` 复制父级的四项上限，`custom` 使用 `subagentBudget`，角色可以进一步收紧 |
| `subagentBudget` | `{"turns":24, "tools":100, "tokens":0, "milliseconds":0}` | `subagentBudgetMode: custom` 下的子 Agent 预算。角色或任务只能收紧各维度 |
| `subagentConcurrency` | `4` | 所有聊天中同时运行的执行者和验收者总数上限，范围 1–32 |
| `orchestrationMode` | `model` | `model` 由模型逐批委派，`auto` 在依赖任务通过验收后自动启动就绪任务 |
| `backgroundNotifications` | `true` | 后台任务完成或暂停后可以唤醒空闲聊天。关闭后，更新留在收件箱中，等用户下次发消息时处理 |

`files` 授予受跟踪文件工具的使用权，`test` 授予 `run_shell_test` 的使用权，两者仍受父级策略限制。
内置的 `coder`、`tester`、`data-analyst` 和 `scientist` 默认拥有两项授权。
`technical-writer` 仅有 `files`，`math-researcher` 仅有 `test`。
其余内置角色和自定义角色默认只读。
显式条目会替换该角色的两个开关，未填写的开关按关闭处理。

例如，下列配置给 `coder` 两项授权，给 `tester` 临时目录测试权限，给[自定义角色](/zh/guide/extend#子-agent-角色)文件编辑权限。

```json
{
  "subagents": {
    "coder": { "files": true, "test": true },
    "tester": { "files": false, "test": true },
    "technical-writer": { "files": true },
    "writer": { "files": true }
  }
}
```

只读调用仍需具备相应能力、启用工具并通过审批。
预算、调度和验收见[编排](/zh/guide/orchestration)。

## MCP

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `mcpServers` | `{}` | 服务器 ID 到 `{ command, args, env }` 或 `{ url, headers }` 的映射。可选字段包括 `enabled`、`capability`、`writeTools`、`exclude`、`overrides`、`timeoutMs`。见[扩展](/zh/guide/extend#mcp) |

Workspace 的 `mcpServers` 会替换 User 的**整份列表**，设为 `{}` 时也一样。
若想从继承的列表开始编辑，点 **Copy User list to Workspace…**。
写入工作区文件前，请检查草稿中的环境变量值和 HTTP 请求头。
**Use User server list** 可移除工作区覆盖。

使用表单修改一项设置时，**Advanced JSON** 中的额外字段会保留。
切换传输方式前，请核对将要移除的字段。
若文件已保存但服务器启动失败，查看 **Running servers**，点 **Reload** 重试当前生效的已保存列表。
面板内未保存的编辑会保留。

## 提示词与工具

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `prompts` | 内置块顺序 | `{id, enabled, prefix}` 数组。可修改每块的静态开头或停用该块。未列出的块按默认内容追加到末尾 |
| `toolPrompts` | `[]` | `{name, enabled}` 数组。未列出的工具按名称排序追加。暂时不可用的插件工具保留原来的位置和开关 |

在 **Settings → Prompts** 查看组装后的消息，在 **Tools** 核对工具列表。
启用的工具仍须通过[执行策略](/zh/reference/tools)检查。

## Skills

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `skills` | `true` | `skill` 工具可用时将技能元数据索引加入系统提示词。关闭索引后仍可使用工具或手动选择技能 |
| `instructions` | `true` | 把受信任项目的指令（`COMONAD.md`、`AGENTS.md`、`.comonad/instructions.md`）加入提示词 |
| `memory` | `true` | 把 Agent 的 `MEMORY.md` 加入提示词 |

Comonad 读取四种来源，每种都有个人和项目两个位置。
详见[技能](/zh/guide/skills)。

## 检查点

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `checkpoints` | `true` | 记录由受跟踪文件工具执行的修改。Shell 写入不在记录范围内 |

关掉 `checkpoints` 插件行会连同服务和审查命令一起移除。
见[检查点](/zh/guide/checkpoints)。

## 审查

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `excludeComonadFromReview` | `true` | 工作区 `.comonad` 目录下的文件不出现在待处理列表、Review 标签页和 Keep All / Undo All 中。它们仍留在日志里保持待处理，关掉此开关即恢复。`Comonad: Review Changed File` 仍可显式打开单个文件。自定义到 `.comonad` 之外的 `planDirectory` 不会被隐藏 |

## 分词器

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `tokenizerDir` | 空 | 本地代码副本的根目录，其中应包含 `src/tokenizers` |

OpenAI 系列模型使用 `tiktoken` 编码。
其他受支持的模型使用本地提供的文件，或在允许联网时首次下载并缓存公开的分词器。
分词器尚在加载、离线且无缓存，或找不到匹配的分词器时，Comonad 按字节长度估算。
此时 `/context` 中的数字应视为估算值。

## 下一步

- [命令](/zh/reference/commands)
- [工具](/zh/reference/tools)
- [开发](/zh/development)
