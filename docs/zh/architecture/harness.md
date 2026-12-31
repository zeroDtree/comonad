# Harness 生命周期

`packages/harness/src/create-harness.ts` 中的 `createHarness` 为每个客户端创建独立的 Cordis 上下文。
它先挂载日志、宿主和设置，再加载配置中的插件行。
如果启用了 Catalog 和 MCP，首次加载完成后才返回。
即使回合失败，调用方也要释放实例。

```ts
import { createHarness, type Host } from '@comonad/harness'

export async function ask(host: Host, text: string, signal: AbortSignal) {
  const app = await createHarness({ host })
  try {
    const session = app.createSession()
    return await app.runTurn({ sessionId: session.id, text, signal })
  } finally {
    await app.dispose()
  }
}
```

宿主负责路径、信任、设置、凭据读取、可选能力和执行环境。
VS Code 适配器补充窗口监听、命令桥、编辑器工具和 UI 行。
`checkpoints` 同时控制变更记录和编辑器审查界面。
CLI 提供范围更窄的工具策略，以及终端或 ACP 的事件处理器。
`dispose()` 停止活动回合并释放整棵插件树，多次调用会等待同一次关闭操作。

### 初始化和关闭

Harness 的目录服务从磁盘发现技能、子代理角色和自定义斜杠命令。
服务商的[模型列表](./hosts-and-transport)有独立的生命周期。
嵌入测试时可显式传入 `rows` 并设置 `pluginFiles: false`，直接注册启用的行，跳过插件文件加载。
有客户端模型宿主时，再绑定 `modelTransport`。

在 `finally` 中关闭应用。
Agent 先停止活动回合，随后 Cordis 释放服务。
启动失败时也会释放已创建的部分。
清理完成后，其他客户端才能接手已保存的工作。

## 会话操作

- 新草稿用 `createSession()`。
  打开当前工作区已有的根会话用 `openSession(id)`。
  ID 不存在时会明确报错。
- `runTurn`、`stop`、`resume`、`fork`、`promptPreview` 和 `contextReport` 都接收明确的会话 ID。
  多个调用方共享实例时，使用不同的 `surface` 标识事件和审批的接收者。
- 打开会话和恢复后台任务是两个操作。
  `openSession(id, { recover: true })` 会在恢复前检查信任、工作区和所有权。
  继续暂停的回合仍需用户明确操作。
- 只读历史使用 `listSessions(directory, workspace)`。
  它不会加载插件、恢复任务或清理存储。

## 历史列表与搜索

VS Code 工作区宿主把可选字段 `sessionHistoryFile` 指向会话目录旁的 `.session-history-v1`。
`packages/harness/src/services/session-history.ts` 中的 `SessionHistory` 负责维护这份私有索引。
索引记录文件身份和可见根会话的摘要，包括标题、工作区路径、消息数以及暂停或恢复标记。
子会话和未使用的文件只保留文件标记。
索引不含对话正文和权限授予记录，标题和路径仍可能涉及隐私。

| 操作 | 处理范围 |
| --- | --- |
| 首次扫描 | 分批读取文档，累计处理约 6 毫秒后在文件之间让出事件循环 |
| 后续扫描 | 核对目录和文件标记，重读变更条目，去掉已删除的条目 |
| 打开或恢复 | 读取真实文档并检查父子关系和所属工作区后，才选择会话或调度任务 |
| 搜索 | 先按工作区过滤再读取正文，在文档间检查取消信号，达到结果上限后停止 |
| 流式传输 | 按活动会话 ID 转发片段，避免每个片段都读取文档 |

分批的时间预算只在文件之间检查，单个大文件可能耗时更长。
索引缺失或不可读时会重新扫描。
索引写入会合并，保存索引失败不影响已落盘的会话。
CLI 和 ACP 通过 `listSessions` 从各自使用的 CLI 存储目录读取历史。

## 单写者

根会话和全部子会话共用一份写入租约。
本机 SQLite 文件 `sessions/.ownership.sqlite` 记录根会话、进程、代次和截止时间。
租期为 30 秒，每 10 秒续约。
原进程退出后可以提前接管。
提交时，代次检查和文件替换处于同一个 `BEGIN IMMEDIATE` 事务的互斥范围内。
失去租约的旧写入者无法通过延迟保存重新取得所有权。
其他进程可以操作不同的根会话。
全库清理在无法确认安全时延后。

会话 JSON 和变更记录沿用原有文件格式。
数据库只协调**同一台机器**上的写入者。
请使用本地文件系统，避免跨主机共享目录或让旧版写入活动的新版本存储。
详见[迁移与恢复](./migration)。

文件版本检查处理另一种并发冲突。
读取文档时会记录已打开文件描述符对应的文件身份。
对于刚变更的文件，存储层还保留内容摘要，用于识别同一文件系统时钟刻度内发生的替换。
界面重绘可以根据文件标记复用已显示的文档，后续主动读取或写入仍须完成更严格的检查。
持有旧版本的写入方必须重新打开当前文档，避免覆盖新内容。

## 公开入口

| 导入路径 | 用途 |
| --- | --- |
| `@comonad/harness` | 生命周期、宿主契约、会话与回合操作 |
| `@comonad/harness/host` | 应用适配器与共享宿主工具 |
| `@comonad/harness/browser` | 纯函数形式的差异、变更记录和引用辅助工具 |
| `@comonad/harness/plugin-api` | 引用解析器、附件及聊天资源类型 |
| `@comonad/harness/testing` | 测试用宿主、脚本化模型和夹具 |

嵌入完整宿主时请使用 TypeScript 的 `moduleResolution: "bundler"`。
Cordis 类型声明中包含无扩展名的导入，严格的 Node ESM 解析无法识别。
浏览器和解析器契约可独立使用 NodeNext。
`pnpm check-boundaries` 在工作区外编译这三种用例，并检查依赖的类型声明。

插件在 `comonad.requires` 中声明所需能力，并共享宿主的 Cordis 和 schemastery 模块。
[DeepSeek Harness 适配器](/zh/guide/extend#deepseek-harness-插件)支持工具注册、工具事件和 schemastery。
各运行时自行维护 Agent 与会话的内部对象。
