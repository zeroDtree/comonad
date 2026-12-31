# 命令

要打开视图或更改编辑器设置，请使用 VS Code 命令面板。
要操作当前聊天，请在 Comonad 输入框中输入斜杠命令。
终端里的 `comonad chat` 等命令见 [CLI 指南](/zh/guide/cli)。

## VS Code 快捷键

| 命令面板标题 | macOS | Windows / Linux | 使用条件或作用 |
| --- | --- | --- | --- |
| **Comonad: Open Chat** | `Cmd+Alt+C` | `Ctrl+Alt+C` | 打开或显示聊天 |
| **Comonad: New Session** | `Cmd+N` | `Ctrl+Alt+N` | 焦点在 Comonad 内时新建聊天 |
| **Comonad: Add Selection to Chat** | `Cmd+L` | `Ctrl+L` | 编辑器中已选中文本，且 Comonad 聊天快捷键已生效 |
| **Comonad: Stop** | `Cmd+Alt+.` | `Ctrl+Alt+.` | 停止前台回合 |
| **Comonad: Review Changes** | `Cmd+Alt+D` | `Ctrl+Alt+D` | 检查点功能可用时审查变更 |

要查找已有会话，搜索 **Comonad: Recent Chats**。
首次配置模型可用 **Comonad: Configure Model Provider**，修改默认值可用 **Comonad: Open Settings**。
在远程窗口中，**Comonad: Open Local Model Settings** 会打开本机的模型服务配置页。

## 其他 VS Code 操作

可以在命令面板中按标题搜索。
部分操作需要先在相应视图选中条目，或启用对应插件。
除 Git 和 Skills 两组外，下表省略 **Comonad:** 前缀。

| 用途 | 命令标题 |
| --- | --- |
| 在独立窗口打开聊天 | **Open Chat in a New Window** |
| 管理会话 | **Open Session**、**Fork Session**、**Rename Session**、**Export Session**、**Select Messages to Delete**、**Delete Session** |
| 处理选中的代码 | **Explain Selection**、**Fix or Improve Selection** |
| 选择模型或重新连接客户端 | **Select Model**、**Reconnect Local Model Host** |
| 调整执行设置 | **Select Preset**、**Select Mode**、**Select Working Directory**、**Select Sandbox Mode**、**Toggle Network** |
| 调整调用审批方式 | **Select Tool Approval Policy**、**Select Approval Response Policy** |
| 恢复挂起回合或停止子 Agent | **Resume Suspended Turn**、**Stop All Subagents** |
| 查看后台 shell 命令 | **Show Task Output**、**Stop Task** |
| 审查受跟踪的修改 | **Open Change Diff**、**Review Changed File**、**Keep All Changes**、**Undo All Changes** |
| 排查问题 | **Show Decision Trace**、**Show Log**、**Reload MCP Servers** |
| **Comonad Skills:** | **Open SKILL.md**、**Reveal in File Explorer**、**Copy Skill Mention**、**Refresh** |
| **Comonad Git:** | **Open Diff**、**Open File**、**Stage**、**Unstage**、**Discard Changes**、**Stage All**、**Unstage All**、**Refresh** |

[检查点审查](/zh/guide/checkpoints)和 Git 暂存各自独立。
执行 **Undo All Changes** 或 **Discard Changes** 前，请先确认文件所在的视图。

## 核心命令

在提示词开头输入 `/`，即可查看当前注册的命令和自定义命令，以及它们的说明和参数提示。
用 `↑`、`↓` 选中条目，按 `Tab` 补全名称。
按 `Enter` 会执行完整匹配的命令，或补全尚未输完的名称。
空格会关闭列表，让你继续输入参数。
消息中途出现的斜杠按普通文本处理。

### 会话与模型

| 命令 | 作用 |
| --- | --- |
| `/help` | 显示内置帮助和插件提供的帮助条目。查看实时命令列表请直接输入 `/` |
| `/clear`、`/new` | 新建聊天，原来有消息的会话仍保留在历史记录中 |
| `/fork` | 从当前会话创建分支，复制聊天内容和会话设置 |
| `/resume` | 恢复挂起的前台回合。若之前的模型请求结果未知，确认重试可能会重复发送请求 |
| `/model` | 选择当前聊天下一轮使用的模型 |
| `/model default` | 在受信任的文件夹中修改 Workspace 默认模型，其他情况修改 User 默认模型。已单独指定模型的聊天保留原选择 |
| `/export` | 将会话导出为 Markdown |
| `/init` | 在工作区第一个文件夹中创建 `COMONAD.md` 模板，已有文件时保留原文件 |

聊天区的 **Stop** 会保留正在后台执行的委派任务。
用 **Comonad: Stop All Subagents** 可以中断这些任务，之后可用任务卡片的 **Resume** 继续。
详见[编排](/zh/guide/orchestration)。

### 检查与维护

| 命令 | 作用 |
| --- | --- |
| `/status` | 查看工作模式、模型、工作区、沙箱与用量 |
| `/permissions` | 查看下一回合的能力、权限规则、审批策略、网络与沙箱设置 |
| `/audit [call_id]` | 列出最近最多 20 条终态事件，或按调用 ID 还原一次工具决策 |
| `/context` | 查看上下文窗口、各部分 token 用量和上次请求的统计 |
| `/cost` | 查看今天和本会话的用量。有相关数据时还会显示缓存、摘要和费用明细 |
| `/summarize [notes] [--rebuild]` | 补充现有摘要，或用 `--rebuild` 根据完整聊天重建。别名为 `/compact` 和 `/compress` |
| `/clean [--all] [--dry-run]` | 清理过期的临时工作目录。`--all` 忽略保留期。可先用 `/clean --dry-run` 查看预计清理的数量 |

编辑失败时，先执行 `/permissions`，再执行 `/audit`，然后用事件中的 ID 执行 `/audit <call_id>`。
[决策轨迹](/zh/guide/audit)会显示是哪一步检查决定了这次调用的结果。

### 审查与生成

| 命令 | 作用 |
| --- | --- |
| `/review [focus]` | 让模型在 Read 模式下关闭网络审查变更，例如 `/review 缺失的测试` |
| `/continue` | 续写最后一条消息 |
| `/impersonate` | 为你起草下一条消息 |
| `/swipe` | 为最后一条回复生成另一个版本 |
| `/regenerate` | 重新生成最后一条回复 |
| `/quiet [text]` | 将回复保存在可复制的独立卡片中，不加入模型对话记录。卡片可包含思考过程、只读工具调用和图片，刷新后仍保留，可单独关闭 |

如需逐个审查文件或撤销变更，请用 **Comonad: Review Changes** 打开[变更审查](/zh/guide/checkpoints)。

## Skills

`/skills` 列出你可以调用的技能和技能文件的问题数。
`/skills <name>` 只显示指定技能的元数据和文件路径，不启动回合。
遇到同名技能，可用 `/skills comonad:demo` 这样的完整 ID 区分来源。
要使用技能，在普通消息中从 `$` 列表选择即可。
详见[运行一个 skill](/zh/guide/skills#运行一个-skill)。

## 自定义命令

在受信任的工作区中创建 `.comonad/commands/explain.md`，或在个人目录下创建 `~/.comonad/commands/explain.md`。

```markdown
---
description: 解释指定的源文件
argument-hint: <path>
---

解释 @$ARGUMENTS 的工作原理。指出入口和一个重要依赖。
```

用工作区中实际存在的路径执行 `/explain src/main.ts`。
Comonad 会替换 `$ARGUMENTS`，再按常规文件、文件夹、符号和行范围规则解析 `@src/main.ts`。
自定义命令会向模型发送提示词。
运行前请检查模板文本和引用的文件。

| 字段 | 作用 |
| --- | --- |
| `name` | 默认为去掉 `.md` 的文件名。建议以英文字母开头，只用英文字母、数字、下划线和连字符。重名时优先执行已注册的命令 |
| `description`、`argument-hint` | 设置选择器里的说明和参数提示。提示字段也可写作 `hint` |
| `allowed-tools`、`model` | 作为元数据读取。当前命令展开逻辑不会据此限制工具或切换模型 |

命令中可以使用 `` !`shell` `` 格式的内联 shell 片段。
Comonad 在参数替换后处理这些片段，因此模板和传入的参数都要检查。
在支持此功能且受信任的编辑器宿主中，片段会在模型回合开始前运行，不经过工具的交互审批。
它们以工作区根目录为执行目录，使用设置文件里的沙箱、网络和禁止读取路径配置，每段超时 20 秒。
受限、不受信任或嵌套的宿主可能会返回失败提示。
需要工具审批时，请使用常规 shell 工具。
命令参数中的 `$name` 文本不会自动变成技能提及。

## 下一步

- [聊天](/zh/guide/chat)介绍输入框、会话历史和生成菜单。
- [安全](/zh/guide/safety)说明展开后的回合可使用哪些权限。
