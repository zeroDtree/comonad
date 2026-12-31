# Agent Client Protocol

通过 `comonad acp`，其他编辑器可以连接 Comonad CLI。
调试编辑器连接之前，先[配置 CLI 服务商](/zh/guide/cli#连接模型)并在终端验证一轮实际对话。
每个工作区单独启动一个进程。

```sh
comonad acp --cwd /absolute/workspace
```

适配器位于 `apps/cli/src/acp/`，随 `apps/cli/dist/comonad.cjs` 分发。
它使用 [TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk) 的稳定版 ACP v1 入口，当前依赖版本固定为 `2.16.1`。
每个进程管理一个 CLI 宿主、一条连接和自己的草稿。

## 建立会话

[标准输入输出传输](https://agentclientprotocol.com/protocol/v1/transports)每行传递一条 UTF-8 JSON-RPC 消息。
标准输出专供协议使用，诊断信息写入标准错误。
ACP 模式不接受 `--json`、`--session` 或命令行位置参数中的提示词。

先发送[初始化请求](https://agentclientprotocol.com/protocol/v1/initialization)。
示例中的目录应替换为实际工作区的绝对路径。
每一步都要等到响应再继续，把返回的会话 ID 填入 `<id>`。

```jsonl
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}
{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/absolute/workspace","mcpServers":[]}}
{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"<id>","prompt":[{"type":"text","text":"介绍这个项目。"}]}}
```

服务端会确认 `cwd` 的真实路径与启动时指定的工作区一致。
客户端无法附加目录、MCP 服务、系统提示词或配置覆盖项。
恢复的会话同样受到[宿主权限](./security)限制。
如果已经检查过项目并需要修改文件，使用 `comonad acp --cwd /absolute/workspace --trust --allow-write` 启动。

### 会话生命周期

| 方法 | 客户端行为 |
| --- | --- |
| [`session/new`](https://agentclientprotocol.com/protocol/v1/session-setup) | 创建当前连接私有的草稿，返回新 ID，未使用的草稿不进入历史 |
| [`session/list`](https://agentclientprotocol.com/protocol/v1/session-list) | 每页最多 100 条当前工作区已保存的根会话，按更新时间倒序。下次传入 `cursor`，值取上一页的 `nextCursor` |
| `session/load` | 打开已有根会话，通过更新事件回放历史 |
| `session/resume` | 打开已有根会话，跳过回放 |
| [`session/prompt`](https://agentclientprotocol.com/protocol/v1/prompt-turn) | 向已打开的会话提交文本或资源链接，在最终响应前接收 `session/update` 通知 |
| `session/cancel` | 发送携带 `sessionId` 的通知，原提示请求返回 `stopReason: "cancelled"` |

列表操作无需启动 Harness。
加载或恢复会话会申请[写入租约](./harness#单写者)，不会自动重试暂停的回合。
确定要重试时，在已暂停的会话中发送 `/resume` 提示。
同一会话的请求要依次发送，避免触发忙碌错误。
其他已打开的会话可以独立运行。
断开连接会取消未完成的任务并释放所有权。

### 输入、更新与决策

仅接受 `text` 和 `resource_link` 两种内容块。
本地 `file:` 地址必须解析到工作区内的文件或目录，并通过当前策略和已保存策略的禁止读取检查。
共享引用解析器先提供文件来源信息。
其他协议的 URI 以文本形式保留，含有用户名或密码的链接会被拒绝。

按调用 ID 关联[工具调用](https://agentclientprotocol.com/protocol/v1/tool-calls)及结果。
`session/request_permission` 针对一次具体调用，提供 `allow_once` 或 `reject_once`。
只有明确选择允许才会放行。
取消、请求失败或等待两分钟后超时都会拒绝授权。
声明支持[表单](https://agentclientprotocol.com/protocol/v1/elicitation)的客户端可以回答选择题。
其他客户端会跳过该问题。

| 结果 | 客户端处理 |
| --- | --- |
| `end_turn` | 完成这一轮更新的显示 |
| `refusal` | 展示拒绝结果并检查工具策略 |
| `max_tokens`、`max_turn_requests` | 先检查耗尽的预算，再决定是否继续 |
| `cancelled` | 撤销待审批操作，停止运行指示 |
| JSON-RPC 错误 `-32603` | 检查脱敏后的消息。暂停时会提示发送 `/resume`，重试前先确认是否已计费 |

## 可选扩展

标准[计划](https://agentclientprotocol.com/protocol/v1/agent-plan)以清单表示。
客户端收到 `plan` 或协商后的 `plan_update`。
本版本所用的[稳定 SDK 协议](https://agentclientprotocol.com/protocol/v1/schema)没有分支或检查点审查方法。
固定版本的 SDK 只在不稳定协议中定义了 `session/fork`。

调用扩展前，检查 `agentCapabilities._meta["io.github.zerodtree.comonad/agent"]` 中的 `version: 1` 和可用的 `methods`。
每个[扩展方法](https://agentclientprotocol.com/protocol/v1/extensibility)使用 `_io.github.zerodtree.comonad/` 前缀，并接收已打开的 `sessionId`。

| 方法后缀 | 作用 |
| --- | --- |
| `fork` | 从空闲根会话创建分支，返回新 `sessionId` |
| `taskGraph` | 返回含依赖、执行状态和验证细节的 `graph`，没有任务图时值为 `null` |
| `pending` | 返回 `available` 及可见待审查文件 `files` 的变更信息 |
| `keep` | 将文件当前版本设为审查基线 |
| `undo` | 恢复基线，遇到外部改动时停止 |

服务端仅在工作区受信任并允许写入时声明审查方法，调用时还会检查是否启用了检查点。
`keep` 和 `undo` 要求会话空闲，`paths` 是非空的待审查文件相对路径数组，并须重新确认。
服务端在审批前后都检查已保存和当前的写策略。
传入 `overwrite` 参数会被拒绝。

## 编辑器范围

依次执行 `pnpm build:deps` 和 `pnpm --filter @comonad/cli test`。
`apps/cli/tests/acp.test.ts` 使用 SDK 客户端、临时工作区和本地流式服务商验证构建后的 Agent。
测试覆盖能力协商、进程重启、并发会话、审批、取消、脱敏及审查冲突。
VS Code 在扩展宿主内部运行 Harness，以便直接处理未保存的编辑缓冲区、审查冲突以及编辑器特有的功能。
