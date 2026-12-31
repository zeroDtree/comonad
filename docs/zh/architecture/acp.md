# Agent Client Protocol

在目标工作区先[配置 CLI 服务商](/zh/guide/cli)，再启动 `comonad acp`。
适配器位于 `apps/cli/src/acp/`，打入 `apps/cli/dist/comonad.cjs`。
它使用稳定版 ACP v1 和固定为 `2.16.1` 的 [TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk)。
每个进程管理一条连接、一个 CLI 宿主及自己的草稿。

## 建立会话

[标准输入输出传输](https://agentclientprotocol.com/protocol/v1/transports)每行传递一个 UTF-8 JSON-RPC 消息。
stdout 专供协议使用，诊断写入 stderr。
先发送[初始化请求](https://agentclientprotocol.com/protocol/v1/initialization)，再依次发送以下请求。
每一步都要等到响应，并将最后一行的占位符替换为实际返回的会话 ID。

```jsonl
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}
{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/absolute/workspace","mcpServers":[]}}
{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"<id>","prompt":[{"type":"text","text":"介绍这个项目。"}]}}
```

`cwd` 必须是指向启动工作区的绝对路径。
客户端不能额外指定工作目录、MCP 服务、系统提示词或配置覆盖项。
所有会话都遵循启动时授予的信任和 CLI 权限。
在已审查的工作区需要允许写入时，可用 `comonad acp --trust --allow-write`。

| 操作 | 语义 |
| --- | --- |
| `session/new` | 创建当前连接私有的新草稿 |
| `session/load` | 打开已有会话并回放历史 |
| `session/resume` | 打开已有会话，跳过回放。需要继续暂停的回合时显式发送 `/resume` |
| `session/list` | 只读列出当前工作区已保存的根会话，按更新时间倒序排列，使用 `nextCursor` 翻页 |
| `session/prompt` | 接受文本和资源链接，通过 `session/update` 流式返回消息和工具调用 |
| `session/request_permission` | 请求单次审批，仅明确允许时放行，等待两分钟后超时 |
| `session/cancel` | 中断指定会话的回合及等待中的审批，原请求返回 `stopReason: "cancelled"` |

本地文件和目录使用共享引用解析器，其他 URI 作为文本。
客户端声明支持[表单](https://agentclientprotocol.com/protocol/v1/elicitation)时可以接收选择题。
断开连接会取消活动任务并释放会话所有权。

## 可选扩展

[稳定协议](https://agentclientprotocol.com/protocol/v1/schema)的标准计划表示清单。
会话分支只出现在该 SDK 的不稳定 schema 中。
任务依赖和变更审查也需要额外信息。
普通客户端无需实现扩展即可对话。

检查 `agentCapabilities._meta["io.github.zerodtree.comonad/agent"]` 中的 `version: 1` 和可用方法列表。
每个[扩展方法](https://agentclientprotocol.com/protocol/v1/extensibility)都以 `_io.github.zerodtree.comonad/` 开头，并接收已打开的 `sessionId`。

| 后缀 | 操作 |
| --- | --- |
| `fork` | 从空闲的根会话创建分支，返回新 `sessionId` |
| `taskGraph` | 读取含依赖关系的任务图，没有任务图时返回 `null` |
| `pending` | 查询检查点是否可用以及待审查的文件 |
| `keep` | 将选定文件的当前状态作为审查基线 |
| `undo` | 恢复选定文件，遇到外部修改时停止 |

审查方法要求工作区受信任、允许写入且启用检查点。
`keep` 和 `undo` 还要求会话空闲、`paths` 为非空的待审查相对路径列表、符合当前写策略并得到新确认。
客户端无法绕过冲突检查。

## 编辑器范围

`apps/cli/tests/acp.test.ts` 使用标准 SDK 客户端验证基本会话和可选能力。
VS Code 仍在扩展进程内运行 Harness。
将编辑器迁出进程还需要解决未保存缓冲区、审查冲突和可选方法的客户端支持。
