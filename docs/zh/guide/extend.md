# 扩展

复用工作流程可以写[技能](/zh/guide/skills)，复用提示词模板可以写[自定义命令](/zh/reference/commands#自定义命令)，接入现有工具服务器可以用 [MCP](#mcp)。
如果要新增工具或支持一种文件格式，可以写 [Cordis](https://github.com/cordiverse/cordis) 插件。
插件会在工作区宿主上运行代码。
信任项目或安装插件前，请先检查代码和依赖。

```mermaid
flowchart TB
  Host["host · log · settings<br/>内置"] --> Tree["Cordis 树"]
  Tree --> Agent["agent"]
  Tree --> Tools["tools"]
  Tree --> LLM["llm"]
  Tree --> UI["chat · settings · views"]
  Tree --> Checkpoints["checkpoints"]
  Tree --> Plugins["你的插件"]
```

工具、模型适配器和视图共享一个 Cordis 上下文。
插件声明所需的服务，注册自己的功能，并在停用时释放它们。

## 插件列表 {#行}

在受信任的工作区中，把下面的条目添加到 `.comonad/cordis.yml`。
如果文件中已有条目，请追加到列表末尾。

```yaml
- id: mine
  name: ./mine.mjs
  config:
    greeting: hello
```

Comonad 先加载内置条目，再读取 `~/.comonad/cordis.yml`，最后读取受信任项目的列表。
后面的同名 `id` 可以覆盖前面的条目。
设置 `disabled: true` 会关闭对应插件。
`./` 和 `../` 相对于写入 `name` 的配置文件所在目录解析。
也可以使用 `~/`、绝对路径、内置名称或包名。
因此示例会查找 `.comonad/mine.mjs`。

## 写一个插件

在 YAML 文件的同一目录下新建 `.comonad/mine.mjs`，写入以下内容。

```js
export const name = 'mine'
export const inject = ['tools']

export function apply(ctx, config) {
  ctx.tools.register({
    name: 'hello',
    description: 'Return the configured greeting.',
    capability: 'ro',
    needsNetwork: false,
    needsWorkspace: false,
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    execute: async () => String(config?.greeting ?? 'hello'),
  })
}
```

1. 打开 **Settings → Plugins**。如果条目尚未出现，点击 **Refresh from config**。
2. 确认 `mine` 已加载，**Settings → Tools** 列出了 `hello`。如果只修改了模块代码，重新加载 VS Code 窗口即可重新读取代码。
3. 在 Read 模式下发送“调用 hello 工具，展示它返回的内容”。若出现审批请求，确认后应看到结果 `hello`。
4. 停用 `mine` 即可移除这个工具。

在 `inject` 中声明要使用的服务。
缺少依赖时，插件会保持等待状态。
可以通过 `ctx.get('plugins')` 获取插件宿主本身。
插件可导出 Schemastery 的 `Config` 模式，在执行 `apply` 前校验配置。
工具注册会自动跟随插件生命周期。
其他资源如果有清理函数，可以像下一节那样从 `ctx.effect` 返回它。
某个条目加载失败时会单独报告错误，其他条目仍可加载。

## 引用解析器 {#引用-resolver}

解析器识别文件内容并返回带类型的片段。
这个单行文件格式以 `%MYF` 为文件头，后面是 UTF-8 文本。
保存为 `.comonad/my-format.mjs`，再向项目列表追加 `- { id: my-format, name: ./my-format.mjs }`。

```js
export const name = 'my-format'
export const inject = ['references']

export function apply(ctx) {
  ctx.effect(() => ctx.references.register({
    id: 'my-format',
    priority: 10,
    extensions: ['.myf'],
    claim: ({ reference, path, head }) =>
      (!reference.range || (reference.range.start === 1 && reference.range.end === 1)) &&
      path.endsWith('.myf') && new TextDecoder().decode(head.subarray(0, 4)) === '%MYF',
    resolve: async (input) => {
      const bytes = await input.readBytes(input.limits.maxReadBytes)
      const text = new TextDecoder().decode(bytes.subarray(4))
      if (text.trimEnd().includes('\n')) throw new Error('Expected one line')
      return [{ kind: 'text', form: 'file', source: { path: input.displayPath }, text }]
    },
  }))
}
```

新建 `example.myf`，只写入一行 `%MYFhello`，在输入框选择 `@example.myf:1-1` 行范围。
解析器应返回 `hello`。
普通文本的 `@文件` 引用可以先只携带来源信息，等需要内容时才读取。
引用服务负责检查路径、读取范围、重复项和大小限制。
`priority` 数字较小的解析器优先尝试。
解析器声明能处理文件后，如果读取失败，会报告错误。
需要处理文档页码时，可以参考仓库中的 `plugins/pdf`。

## 安装与管理

在 **Settings → Plugins → Install…** 中可以选择随包提供的插件或自己的插件文件夹。
支持聊天视图的宿主默认安装 **Markdown math (KaTeX)**。
**PDF documents** 可按需安装。
安装会把插件复制到 `~/.comonad/plugins/<id>` 并在个人列表中登记。

选择插件可以查看依赖、服务提供方以及停用后受影响的插件。
找不到模块时，先检查加载状态和 **Path**。
具体错误可通过 **Comonad: Show Log** 查看。

**Disable** 和 **Enable** 优先修改已声明该 ID 的受信任项目列表，其次修改已声明该 ID 的个人列表。
未在两处声明的内置插件，优先写入受信任项目，否则写入个人列表。
编辑器重写 YAML 列表时不会保留注释。
**Uninstall** 会从个人和受信任项目的列表中移除相应条目，删除由 Comonad 管理的安装副本。
单独引用的源文件夹会保留。

## DeepSeek Harness 插件

`harness` 条目支持 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的工具定义和工具事件。
要试验执行前拦截，可追加下列条目，把模块保存为 `.comonad/permission-gate.mjs`。
保持 `mine` 启用，再次调用 `hello` 时会看到插件给出的拒绝原因。
测试其他策略前请先停用 `permission-gate`。

```yaml
- { id: permission-gate, name: ./permission-gate.mjs }
```

```js
export const name = 'permission-gate'
export const inject = ['tools']

export function apply(ctx) {
  ctx.on('tools/pre-execute', (exec, next) =>
    exec.name === 'hello'
      ? { kind: 'deny', reason: 'Greeting tool disabled by policy.' }
      : next(),
  )
}
```

`ctx.tools.register` 接受两种工具格式。
支持的事件为 `tools/pre-execute`、`tools/execute`、`tools/post-execute` 和 `tools/result`。
Comonad 共享 `@deepseek-ai/cordis` 和 `@deepseek-ai/schemastery`，并为 `@deepseek-ai/dsh-brand`、`@deepseek-ai/dsh-tools` 和 `@deepseek-ai/dsh-llm` 提供辅助函数。
其他导入由 Node 正常解析。
兼容范围不包括内部 Agent 和会话 API。

## Hooks

在 VS Code 中，个人钩子保存在扩展全局存储目录的 `hooks.json`。
即使工作区不受信任，宿主也可以读取它。
受信任的工作区还可以通过 `.comonad/hooks.json` 追加处理器。
[CLI](/zh/guide/cli) 还要求显式开启钩子和项目插件的宿主权限。

钩子可以运行宿主命令或把事件数据发给外部服务。
启用前请先核对配置。
命令钩子直接启动进程，独立于 shell 工具的审批流程。
在能通过 PATH 找到 `node` 的宿主上，以下示例会拦截前文的 `hello` 工具。

```json
{
  "PreToolUse": [
    {
      "matcher": "hello",
      "hooks": [
        {
          "type": "command",
          "command": "node",
          "args": ["-e", "console.error('Greeting disabled by hook.'); process.exit(2)"]
        }
      ]
    }
  ]
}
```

- 事件包括 `SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`PostToolUseFailure` 和 `Stop`。
- 处理器类型有 `command`、`http`、`mcp_tool` 和 `prompt`。匹配的处理器并发运行。
- 工具事件的 `matcher` 可以写一个工具名，也可用逗号或 `|` 分隔多个工具名。处理器的可选 `if` 字段按权限规则匹配调用。
- 命令从标准输入接收事件 JSON。同步 `PreToolUse` 命令返回退出码 2 时会阻止调用，标准错误输出用作原因。
- 执行前的钩子可以返回包含 `hookSpecificOutput.permissionDecision: "deny"`、`permissionDecisionReason` 或 `updatedInput` 的 JSON。`updatedInput` 替换调用参数。`allow` 决定不能授予策略未开放的权限。
- 命令设置 `async: true` 后可以把 `additionalContext` 排入后续回合，无法阻止当前调用。

钩子没有生效时，请核对 JSON、工具名、工作区信任状态和宿主日志。
缺失或格式错误的钩子文件会被跳过。

## 其他扩展点

| 机制 | 配置位置 |
| --- | --- |
| 项目指令 | 受信任的工作区及向上最多两级目录中的 `COMONAD.md` 和 `.comonad/instructions.md`。某一级没有 `COMONAD.md` 时，读取同级 `AGENTS.md` |
| 项目规则 | 工作区根目录下的 `.comonad/rules/*.md` |
| [技能](/zh/guide/skills) | 支持的个人或项目目录中的 `<名称>/SKILL.md` |
| [命令](/zh/reference/commands#自定义命令) | `.comonad/commands/*.md` 或 `~/.comonad/commands/*.md` |
| 记忆 | Agent 管理的 `MEMORY.md`，通过 `memory` 读取或追加 |
| [回合图](/zh/guide/graphs) | `graph` 设置和插件提供的节点与路由 |

### 子 Agent 角色

在受信任的项目中新增 `.comonad/agents/writer.md`，也可以在个人目录新增 `~/.comonad/agents/writer.md`。
正文提供工作指令，文件头选择能力和工具。

```markdown
---
name: writer
description: 编写一篇简短的技术说明。
mode: sw
network: false
capabilities: [ro, rw, shell_ro]
tools: [read_file, grep_files, write_file, edit_text, message]
maxTurns: 20
maxTools: 60
maxTokens: 0
maxMilliseconds: 0
---

阅读相关源文件，按要求写出说明。
列出改动的文件，并为每条结论注明依据。
```

要让这个自定义角色能修改文件，请在 **Settings → Subagents → Write files** 授权，或将以下条目合并到[设置](/zh/reference/settings#编排器与子-agent)。

```json
{ "subagents": { "writer": { "files": true, "test": false } } }
```

角色 ID 取自 `name` 或去掉 `.md` 的文件名。
ID 会转为小写，以字母或数字开头，只能包含 ASCII 字母、数字、`.`、`_` 和 `-`，最多 64 个字符。
任务中用 `"role": "writer"` 选用它。
自定义角色覆盖内置 ID 时，不会继承内置角色的默认授权。

- `mode` 或 `workMode` 默认为 `ro`。能力必须同时符合该模式和子 Agent 的上限，即 `ro`、`ro_plan`、`rw`、`shell_ro`、`shell_test`。风险等级由能力推导。联网需要同时满足 `network: true` 和父级允许。
- `tools` 从可用工具中选择。省略时只提供只读工具。用 `disallowedTools` 按名称排除工具。
- 自定义角色需要在 `subagents` 中显式授予受跟踪的文件写入权限（`files`）或 `run_shell_test` 权限（`test`）。仅填写文件头无法取得这些权限。每条设置会同时替换两个开关。
- 子 Agent 不能写计划、运行完整 shell、向你提问或继续委派。父级策略和[审批规则](/zh/guide/orchestration#审批与上限)仍然生效。
- 在 `subagentBudgetMode: custom` 下，四个 `max…` 字段可收紧对应的子 Agent 上限。0 表示不限。默认的 `inherit` 复制父级上限，忽略这些字段。任务在两种模式下都可以进一步收紧上限。

### MCP

在 **Settings → MCP** 中添加 stdio 命令（`command`、`args`、`env`）或流式 HTTP 端点（`url`、`headers`）。
启用前请核对服务器与工具说明。
stdio 服务器会在宿主上启动进程。
设置决定各项调用按哪种权限检查，因此要正确标记所有能修改数据的工具。

下列[设置](/zh/reference/settings#mcp)中的服务器默认停用，替换占位 URL 并启用后才能连接。

```json
{
  "mcpServers": {
    "docs": {
      "enabled": false,
      "url": "https://example.invalid/mcp",
      "capability": "ro",
      "writeTools": ["publish"],
      "exclude": ["delete"]
    }
  }
}
```

工具名称规范化后显示为 `server__tool`。
单工具 `overrides` 优先于 `writeTools` 和服务器 `capability`，后者默认为 `ro`。
HTTP 工具默认要求联网。
在此例中，`docs__publish` 需要 `rw`，`delete` 则不会列出。

保存或点击 **Reload** 可以重新连接，再到 **Running servers** 查看结果。
否则，聊天回合也可以按需连接。
停用服务器会关闭连接并移除工具。
Workspace 的 `mcpServers` 会替换 User 的完整列表。
分享工作区文件前，请检查请求头和环境变量值。

## 下一步

- [工具](/zh/reference/tools)列出内置工具及其能力。
- [安全](/zh/guide/safety)介绍调用检查方式。
- [开发](/zh/development)介绍测试宿主和公共插件 API。
