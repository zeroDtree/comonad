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
