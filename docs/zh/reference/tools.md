# 工具

在 **Comonad: Open Settings → Tools** 中可以启用、停用工具或调整工具顺序。
切换模式后，Comonad 可以继续向模型发送同一组工具定义，方便服务端复用提示词缓存。
每次执行前，系统都会检查当前回合的能力、网络权限、工作区、沙箱和审批策略。
例如，Chat 模式可以发送工具定义，但不会执行工具。

调用失败时，用 `/permissions` 查看下一回合的权限，用 `/audit <call_id>` 查看某次调用执行或被拒绝的原因。
检查顺序见[安全](/zh/guide/safety)，终端额外限制见 [CLI 指南](/zh/guide/cli)。

## 目录

最后一列列出运行工具所需的能力。
工作模式决定能力上限，宿主、当前生成方式和委派任务还可以进一步收紧权限。

| 用途 | 工具名 | 所需能力 |
| --- | --- | --- |
| 查看工作区 | `list_dir`、`find_files`、`read_file`、`grep_files`、`git_diff` | `ro` |
| 修改文件 | `write_file`、`edit_text` | `rw` |
| 在 VS Code 中查看符号和诊断 | `find_symbols`、`get_diagnostics` | `ro` |
| 在 VS Code 中按范围编辑 | `edit_ranges` | `rw` |
| 启动 VS Code 任务 | `run_task` | `shell_rw` 和 `no-sandbox` |
| 运行命令 | `run_shell_readonly`、`run_shell_test`、`run_shell` | 依次为 `shell_ro`、`shell_test`、`shell_rw` |
| 管理后台命令 | `start_shell`、`stop_shell` / `shell_output` | `shell_rw` / `ro` |
| 在 Plan 模式中读取计划 | `list_plans`、`read_plan` | `ro_plan` |
| 在 Plan 模式中写入计划 | `write_plan`、`edit_plan` | `rw_plan` |
| 更新待办或提问 | `todo_write`、`ask_user` | `ro` |
| 加载技能或读取、追加记忆 | `skill`、`memory` | `ro` |
| 计算 | `calculate`、`describe_numbers`、`percentile`、`convert_units` | `ro` |
| 访问网页 | `fetch_url`、`web_search` | `ro`，并开启网络 |
| 协调任务 | `task_graph`、`delegate`、`task_wait`、`task_status`、`task_report`、`task_cancel`、`resume`、`message` | `ro`，还受角色限制 |
| 调用 MCP 服务 | `server__tool` | 由服务器或单个工具的配置决定 |

### 文件与搜索

下表展示模型收到文件操作请求后可以使用的工具参数。

| 需求 | 工具与参数示例 |
| --- | --- |
| 按名称找测试文件 | `find_files` 传入 `{"glob":"**/*.test.ts","max":30}`。默认返回 200 个文件，最多 400 个 |
| 搜索文件内容 | `grep_files` 传入 `{"pattern":"export +class","path":"src","max":50}`。正则表达式不区分大小写 |
| 读取部分文本 | `read_file` 传入 `{"path":"src/main.ts","startLine":40,"lines":25}`。行号从 1 开始 |
| 读取 PDF 指定页 | `read_file` 传入 `{"path":"manual.pdf","pages":"1-5"}`。在 **Settings → Plugins** 安装 **PDF documents** 可读取带页码的文本。扫描件需要有文本层 |
| 读取图片 | `read_file` 传入 `{"path":"chart.png"}`。PNG、JPEG、WebP 和 GIF 会作为图像发送给模型，每张最多 4 MiB |

搜索目录时会跳过 `node_modules`、`.git`、构建产物等忽略目录，以及 `.gitignore` 匹配的路径。
`grep_files` 会列出跳过的二进制文件和超过 1,000,000 字节的文件。
默认命中上限取自 `grepMaxHits`（1,000 条）。
单次调用可用 `max` 调整到 1–5,000 条。
如果看到 `[...truncated at N hits]`，可缩小目录范围或改用更精确的表达式。

### 聊天操作

`todo_write` 会替换会话的整个待办列表，条目状态可以是 `pending`、`in_progress` 或 `completed`。
同一时间最多有一项处于进行中。
在聊天底部选择 **New list** 或传入空的 `items` 数组可以清空列表并保留聊天，重新加载后也不会恢复旧列表。

`ask_user` 会在聊天内显示提问卡片，提供单选按钮、多选框和文本输入框。
多选时可以同时提交勾选项和补充文字。
聊天面板关闭时，面板里的问题会等待你重新打开并回答。
`questionNotification` 控制带有 **Open Chat** 按钮的通知。
`@comonad` 参与者使用 VS Code 的选择框或输入框。

## 编排工具

只有根会话的编排器能使用七个任务管理工具。
`message` 提供与子 Agent 协作的共享邮箱。

| 目的 | 工具 | 参数示例 |
| --- | --- | --- |
| 创建或修订任务图 | `task_graph` | [完整示例](/zh/guide/orchestration#一个小任务图) |
| 派发就绪任务 | `delegate` | `{"tasks":["explore"]}` |
| 查看任务板 | `task_status` | `{}` |
| 读取执行报告 | `task_report` | `{"task":"explore","offset":0,"limit":4000}` |
| 等待验收 | `task_wait` | `{"tasks":["explore"],"until":"verified","timeoutMs":60000}` |
| 取消任务 | `task_cancel` | `{"tasks":["explore"]}` |
| 继续中断的任务 | `resume` | `{"tasks":["explore"]}` |

`delegate` 和 `resume` 派发后立即返回。
聊天区的 **Stop** 结束前台回合，后台任务继续运行。
任务卡片上的 **Stop** 中断这项任务，之后可以恢复。
`task_cancel` 则取消指定的执行。
任务状态、验收和子 Agent 继承的限制见[编排](/zh/guide/orchestration)。

## Skills

`skill` 传入 `{}` 会列出模型可加载的技能。
`{"query":"pdf"}` 在名称与描述中搜索不区分大小写的子串，最多返回 20 条。
`{"name":"comonad:demo"}` 加载正文、根目录、SHA-256 和资源清单，清单包含相对路径和大小。
资源内容由 `read_file` 按常规路径检查读取。

省略来源时，名称必须唯一。
技能不存在、格式错误、禁止模型调用或名称有歧义时，工具会说明原因。
加载成功后会写入带有 `kind: "skill"` 和 `via: "tool"` 的审计记录。
要主动使用技能，请从[技能选择器](/zh/guide/skills#运行一个-skill)选取。
技能的 `allowed-tools` 字段不会授予权限。

## Shell 工具

| 工具 | 可写范围 |
| --- | --- |
| `run_shell_readonly` | 不可写，需要操作系统沙箱 |
| `run_shell_test` | 只能写私有临时目录，需要操作系统沙箱且沙箱模式允许写入 |
| `run_shell`、`start_shell` | 遵循沙箱模式。`workspace-only` 和 `workspace-write` 都只允许写工作区。`no-sandbox` 下命令不受沙箱约束，要求开启网络 |
| `run_task` | VS Code 在 Comonad 沙箱外启动任务，只有 `no-sandbox` 允许该工具 |

测试时，`COMONAD_SCRATCH` 指向私有临时目录，`TMPDIR`、`HOME` 和 `XDG_CACHE_HOME` 都指向其中。
可把构建产物和缓存放在这里。
并行的子 Agent 各有独立的临时目录。
嵌套运行的 Comonad 通过外层宿主的代理请求 shell 权限。
请求超出外层权限时会返回 `BrokerCapabilityDenied`，缺少代理时会返回 `NestedSandboxUnsupported`。

模型可为前台 shell 调用请求 1–300 秒的 `timeout`。
没有指定时使用 `commandTimeout`，默认 60 秒。
开启 `commandTimeoutOverride` 后始终使用配置值，配置值可超过 300 秒。
详见[设置](/zh/reference/settings#策略与工作区)。

## 后台任务

`start_shell` 没有超时限制。
使用 `shell_output` 查看输出，用 `stop_shell` 或 VS Code 的 **Tasks** 视图停止进程。
该视图还提供输出预览。
停止前台回合会保留这些后台进程。

## MCP

在[设置 → MCP](/zh/reference/settings#mcp)中配置 `mcpServers`。
单个工具的覆盖值优先级最高，其次是指定哪些工具具有 `rw` 能力的 `writeTools`。
其余工具使用服务器的 `capability`，默认是 `ro`。
HTTP 工具默认需要网络权限。
用 `exclude` 可以排除工具。
传输方式和信任边界见[扩展](/zh/guide/extend#mcp)。

## 下一步

- [命令](/zh/reference/commands)列出可以手动执行的操作。
- [检查点](/zh/guide/checkpoints)说明哪些文件变更可以撤销。
