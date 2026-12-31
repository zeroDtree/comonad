# 安全

批准工具调用前，先运行 `/status`，核对当前聊天的工作模式、网络访问权限和沙箱。
只想修改当前聊天时，打开 **Comonad: Open Settings → Session → Policies**。
用 **Compare values** 查看它继承了哪些设置。

| 目标 | 建议起点 |
| --- | --- |
| 只讨论代码，不运行工具 | 选 **Chat** 模式 |
| 只查看当前工作区 | 在支持操作系统隔离的宿主上，选 **Read** 模式和 **Workspace read** 沙箱 |
| 每次修改前先确认 | 选 **Edit** 模式、**Manual** 审批和 **Ask** 响应，同时检查已有的放行规则 |
| 先把方案写入计划文件 | 选 **Plan** 模式、可写沙箱，并允许写入计划文件 |
| 弄清某个调用为什么被拦截 | 修改策略前先查[决策轨迹](/zh/guide/audit) |

工作模式限定可用工具，审批决定符合条件的调用能否继续，沙箱限定文件访问范围。
前面已经拒绝的能力，后续步骤无法恢复。

## 如何判断一次调用能否执行

```mermaid
flowchart TB
  Call["工具调用"] --> Cap{"能力 + 网络"}
  Cap -->|否| Reject["拒绝"]
  Cap -->|是| Rule{"用户规则<br/>deny / ask / allow"}
  Rule -->|deny| Reject
  Rule -->|ask| Response{"审批响应策略"}
  Rule -->|allow| Sandbox["Sandbox mode"]
  Rule -->|未命中| Approval{"工具审批策略"}
  Approval -->|拒绝| Reject
  Approval -->|"询问：危险命令"| Danger{"危险命令策略"}
  Approval -->|"询问：其它"| Response
  Approval -->|执行| Sandbox
  Danger -->|询问| Response
  Danger -->|放行| Sandbox
  Danger -->|llm_review| Review["独立 LLM 复核"]
  Review -->|允许| Sandbox
  Review -->|拒绝| Response
  Response -->|拒绝| Reject
  Response -->|放行| Sandbox
```

| 检查项 | 设置 | 可选值 |
| --- | --- | --- |
| 工作模式 | `mode` | `chat`、`ro`、`sw`、`aw`、`plan` |
| 网络访问 | `network` | `true`、`false` |
| 用户规则 | `permissions` | `deny`、`ask`、`allow` 三个列表 |
| 工具审批 | `approval` | `manual`、`whitelist_accept`、`blacklist_reject`、`universal_accept`、`universal_reject` |
| 危险命令 | `dangerousCommands` | `ask`、`allow`、`llm_review` |
| 审批响应 | `approvalResponse` | `ask`、`never` |
| 沙箱 | `sandboxMode` | `workspace-read`、`read-only`、`workspace-only`、`workspace-write`、`no-sandbox` |

**User** 设置保存在 `~/.comonad/settings.json` 中。
受信任项目的 `.comonad/settings.json` 可以覆盖这些设置。
**Session** 覆盖项只对选中的聊天生效。
CLI 还会施加自己的[权限上限](/zh/guide/cli)，恢复会话时也会执行检查。

## 1. 工作模式

工作模式决定 Agent 可以使用哪些能力。

| 模式 | 能力 |
| --- | --- |
| Chat（`chat`） | 没有工具，纯对话 |
| Read（`ro`） | 读文件、只读 shell |
| Edit（`sw`） | + 修改文件，+ 测试 shell（工作区只读、仅临时目录可写） |
| Execute（`aw`） | + 完整 shell |
| Plan（`plan`） | 读文件、只读 shell，读写计划文件 |

模式是硬上限：显式能力集只能收窄它。Plan 会话即使显式给了 `rw`，也不能写项目文件。模式是一个设置；
每轮把当前设置合并进该聊天的策略。

要在当前聊天中制定计划，在输入区选择 **Plan**。点 **View this chat’s policies…** 可打开
**Settings → Session → Policies**，分别核对审批、网络和沙箱设置。
计划文件需要允许写入的沙箱，以及放行 `rw_plan` 的审批策略或规则。
否则 `write_plan` 和 `edit_plan` 会被隐藏或拒绝，计划留在总结中。

命令面板中的 **Comonad: Select Mode** 等操作修改选择器所示文件的默认值，保留已有的聊天覆盖。

## 2. 网络访问策略

`network: false` 会拦截声明需要联网的工具，并限制沙箱内命令的联网能力。
沙箱保留环回接口，供本地测试和进程间通信使用。
只在任务需要时启用网络访问。

即使关闭这个开关，聊天仍会向所选服务商发送模型请求。
VS Code 的 `run_task` 由编辑器自己的进程在操作系统沙箱外运行。
[Hook、MCP 和插件](/zh/architecture/security)的权限也需要单独检查。

## 3. 用户规则

在 **Settings → Policies → User rules** 中输入规则，每行一条。
只写工具名会匹配该工具的所有调用，括号中的模式可限定要匹配的命令、路径或 URL。
下面的示例分别放在三个列表里。

| 列表 | 示例 | 作用 |
| --- | --- | --- |
| `deny` | `read_file(**/.env)` | 拒绝读取名为 `.env` 的文件 |
| `ask` | `run_shell(npm run test:*)` | 对匹配的命令及其变体请求确认 |
| `allow` | `fetch_url(domain:example.com)` | 在已允许网络访问的前提下，对这个域名及其子域名放行该工具 |

Comonad 按 `deny` → `ask` → `allow` 的顺序检查，以首个匹配的列表为准。
命中 `allow` 后会跳过工具审批策略，即使该策略为 `universal_reject`。
能力、网络、沙箱和宿主限制仍然有效。
保存前缀规则前请核对完整命令，后续匹配的命令可能带有额外参数。

## 4. 工具审批策略

| 策略 | 直接执行 | 先询问 | 拒绝 |
| --- | --- | --- | --- |
| `manual` | – | 全部调用 | – |
| `whitelist_accept` | `ro`、`shell_ro`、`ro_plan`、`rw_plan` | 其余调用 | – |
| `blacklist_reject` | 其余调用 | 危险命令 | `rw`、`shell_test`、`shell_rw`、`rw_plan` |
| `universal_accept` | 全部调用 | 危险命令 | – |
| `universal_reject` | – | – | 全部调用 |

此表只适用于未命中用户规则的调用。
白名单和黑名单中的能力集合固定。
在 `blacklist_reject` 和 `universal_accept` 下，[危险命令设置](#危险命令)可以改变确认方式，但无法重新放行已经被拒绝的能力。

## 5. 审批响应策略

- `ask`：把每条确认交给应答方 —— 聊天面板、聊天参与者或兜底对话框。应答方只回答自己聊天的请求。没有
  应答方时请求按拒绝处理，绝不默认放行。
- `never`：所有确认直接拒绝，不显示。

审批暂停回合时，请按编号检查每项调用和参数。**Allow once** 或 **Deny** 对整组调用生效。
在一个聊天视图中回答后，另一个视图中的按钮也会失效。

有可保存的规则时，展开 **Remember a rule for this chat…**，核对规则内容、匹配的调用编号，
以及未来可能匹配的范围。即使规则只匹配部分调用，**Allow and remember in this chat**
也会立即放行本次请求中的**全部调用**。要移除规则，可点 **View or remove in Policies**，
或打开 **Settings → Session → Policies → Allow**。User 和 Workspace 的默认设置保持不变。

**Stop** 会终止前台 shell 命令及其进程树，撤回待审批请求并拒绝执行。
`start_shell` 启动的后台任务仍会继续运行，可在 Tasks 视图中或用 `stop_shell` 停止。

## 6. 沙箱模式

文件工具直接检查路径。
需要隔离的命令在 macOS 上使用 `sandbox-exec`，在 Linux 上使用 `bwrap`。
下表还受操作系统权限、禁止访问的路径和工具自身更严格的限制约束。

| 模式 | 显示名称 | 读取 | 写入 |
| --- | --- | --- | --- |
| `workspace-read` | Workspace read | 工作区与系统运行时 | 无 |
| `read-only` | Read only | 任意位置 | 无 |
| `workspace-only` | Workspace only | 工作区与系统运行时 | 工作区 |
| `workspace-write` | Workspace write | 任意位置 | 工作区 |
| `no-sandbox` | No sandbox | 任意位置 | 任意位置 |

**Workspace write** 允许读取工作区以外的文件。
如果编辑时也要限制读取范围，请选 **Workspace only**。
即使在可写模式下，只读命令也不能写文件。
测试命令需要可写模式，但只能写入自己的临时目录。

在 **No sandbox** 模式下开启网络后，普通可写命令不经过沙箱包装，子进程环境中也不会设置 `COMONAD_SANDBOX_ACTIVE`。
关闭网络后，Comonad 会拒绝此类命令，因为无法对其实施网络限制。
只读命令、测试命令和 `git_diff` 仍需要操作系统隔离。
VS Code 的 `run_task` 在沙箱外运行，要求选择 **No sandbox**。

### 没有 OS 沙箱

通过 `/status` 或聊天底部查看工作区宿主的沙箱状态。
在 Windows 或没有受支持沙箱程序的宿主上，即使配置文件指定了受限模式，VS Code 中也只有 **No sandbox** 可供选择并实际生效。
编辑器仍会对文件工具执行路径检查，但联网的可写命令可能以你的用户权限运行。
只读命令和测试命令无法使用。

如果没有可用的隔离能力，CLI 仍保留文件访问限制，并禁用命令工具和 Git 检查。
缺少沙箱不会扩大 CLI 获得的授权。
详见[安全与信任](/zh/architecture/security)。

### 工作区边界细节

- `workspace-write` 下的普通命令和测试命令都将 `TMPDIR` 指向 `<scratch>/tmp`。
  测试命令还会把 `TMP`、`TEMP`、`HOME`、`XDG_CACHE_HOME` 和 `PYTHONPYCACHEPREFIX` 指向 `$COMONAD_SCRATCH` 下的独立目录。
  Linux 还会通过 Bubblewrap 提供私有的 `/tmp`。
- 在 macOS 上，嵌套运行的 Comonad 通过宿主的权限代理申请更窄的沙箱。
  超出外层沙箱权限的请求会收到 `BrokerCapabilityDenied`。
- 文件工具先解析符号链接再检查路径范围，拒绝访问禁读路径，并保护 `.git` 不被写入。
  `denyReadPaths` 默认为 `.env` 和 `**/.env`。
  未隔离的命令不受这些文件工具检查的约束。
- 命令、Hook 和 MCP 服务器只继承系统路径、用户、语言区域和临时目录等有限的环境变量，关闭隔离时也一样。
  命令型 Hook 或 MCP 服务器可以在各自的 `env` 中增加变量值。
  请勿把密钥写入项目文件。
  受信任的进程内插件能访问宿主环境。

## 编排器与子 Agent

主聊天负责记录任务图、委派任务并整合结果。
子 Agent 无法继续委派任务或管理上级的任务图。
它的实际权限只能在上级授权的范围内进一步收紧。

| 策略 | 子 Agent 的权限上限 |
| --- | --- |
| 能力 | 取上级、角色和任务授权的交集，再限定为 `ro`、`ro_plan`、`shell_ro`、`rw` 和 `shell_test` |
| 网络 | 需要上级和角色都允许。任务可以进一步关闭网络。 |
| 用户规则 | 继承限制，按 `deny` → `ask` → `allow` 的顺序检查 |
| 工具审批 | 继承上级的审批策略 |
| 危险命令 | 固定为 `ask` |
| 审批响应 | 固定为 `never`，因此任何需要确认的请求都会被拒绝 |
| 沙箱 | 综合上级和委派限制，分别取更严格的读写范围 |

### 为什么委派的修改会失败

子 Agent 无法交互式申请写入授权。
写入需要匹配的 `allow` 规则，或本来就允许写入的策略，例如 `universal_accept`。
若无匹配规则，`blacklist_reject` 会拒绝 `rw`，`manual` 和 `whitelist_accept` 则会要求确认。
需要人工审批的修改应交给主聊天完成。

`files` 授予受跟踪的文件工具，`test` 授予 `run_shell_test`。
子 Agent 可以通过 `ro_plan` 读取计划，但不能调用 `write_plan` 和 `edit_plan`。
上级处于 **Read** 模式时，子 Agent 不能写入。
上级处于 **Plan** 模式时，只能委派只读研究任务。
创建或修订任务时，如果任务需要 `rw` 或运行命令验收，都会被拒绝。
**Build plan** 会归档研究任务图，使用计划文件和新的任务图开始实现。

### 验收与并行

写入任务至少需要一条 `review` 或 `command` 验收标准。
Comonad 会为这些检查指定内置的 `reviewer` 或 `tester`。
项目中的角色文件无法替换验收方，模型也无法将自己的工作标为已验收。

子任务的文件修改会记入[主聊天的变更日志](/zh/guide/checkpoints)。
对同一路径的写入会依次执行，不同文件可以并行写入。
应当把任务间传递的消息视为不可信输入。

聊天中的 **Stop** 中断当前回合。
已委派的任务仍会继续，除非你在任务图中停止它。
手动停止的任务可以恢复，`task_cancel` 则会丢弃该任务。
角色的默认授权、验收流程与限制见[编排](/zh/guide/orchestration)。

## 命令超时

前台 shell 调用可带模型选择的 `timeout`（秒），限制在 1–300。`commandTimeout` 默认 60 秒。
**Always use the command timeout**（`commandTimeoutOverride`）会用固定值覆盖模型的选择。
`start_shell` 任务没有超时。

## 危险命令

Comonad 会识别 `sudo`、强制推送 Git 提交等命令模式。
在 `universal_accept` 下，或在 `blacklist_reject` 下遇到未列入黑名单的能力时，`dangerousCommands` 决定下一步。

| 取值 | 处理方式 |
| --- | --- |
| `ask`（默认） | 请求审批 |
| `allow` | 跳过这项额外确认 |
| `llm_review` | 由独立模型复核。若模型拒绝、超时、出错或返回格式错误，则请求审批。 |

复核模型会收到命令、工作目录、工作模式、沙箱和告警原因，不会收到整段对话。
`modelRoutes.dangerReview` 指定复核模型，默认使用聊天模型。
若 `approvalResponse` 为 `never`，需要人工确认的请求会直接被拒绝。

已有的用户规则优先。
`manual`、`whitelist_accept` 和 `universal_reject` 保持原有行为。
尤其要注意，白名单中的能力即使匹配危险命令模式也会自动放行。
如需拦截某个命令，请为它设置 `deny` 或 `ask` 规则。

删除本会话自己的工作成果时，可以免去额外的删除警告。
判定范围包括会话创建并跟踪的文件、它创建的整个目录树和私有临时目录。
使用通配符时，固定前缀应落在会话拥有的目录中。
常规审批和沙箱检查仍然有效。

## 预设

运行 **Comonad: Select Preset** 可同时修改五项默认值。
所有预设都将 `approvalResponse` 设为 `ask`。
选择器会显示受影响的文件，并保留已有的聊天覆盖项。
**Plan** 需通过工作模式单独选择。
`allowFullAccess: false` 会隐藏 **Unrestricted**。

| 预设 | Work mode | Tool approval | Network | Sandbox mode |
| --- | --- | --- | --- | --- |
| Ask | `sw` | `manual` | off | `workspace-write` |
| Auto | `aw` | `universal_accept` | off | `workspace-write` |
| Read only | `ro` | `whitelist_accept` | off | `read-only` |
| Unrestricted | `aw` | `universal_accept` | on | `no-sandbox` |

**Unrestricted** 允许未隔离的可写命令访问网络，使用前请核对实际生效的设置。

## 决策轨迹

Comonad 会尝试为调用实际经过的每一层记录一个节点。
调用被拒绝或进入执行阶段时会记录终态事件。
`/audit <call_id>` 可以根据终态还原检查过程，并显示当时的策略快照。
详见[决策轨迹](/zh/guide/audit)。

## 工作区信任

在不受信任的工作区中，Comonad 不加载项目插件、Hook 和指令文件。
工具调用仍遵循实际生效的审批策略与沙箱限制。

## 下一步

- [检查点与审查](/zh/guide/checkpoints) —— Agent 写入的文件会怎样
- [设置](/zh/reference/settings) —— 所有安全相关设置
- [架构](/zh/architecture/overview) —— 运行时如何执行权限检查
