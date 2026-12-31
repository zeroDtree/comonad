# 架构总览

VS Code 工作区扩展和 CLI 分别在工作区所在的机器上创建 Harness 实例。
本机扩展或 `comonad model serve` 可以在另一台机器上提供模型服务。
文件、命令执行和变更审查都留在工作区一侧。

```mermaid
flowchart TB
  Editor["VS Code 工作区扩展"] --> H["Harness"]
  Terminal["终端或 ACP 客户端"] --> CLI["CLI"]
  CLI --> H
  H --> Exec["本机执行、沙箱与变更记录"]
  H --> Runtime["工作区一侧的模型宿主"]
  H --> Bridge["模型桥接客户端"]
  Bridge --> VS["VS Code 命令桥"]
  Bridge --> SSH["SSH 反向转发"]
  VS --> UIHost["本机扩展"]
  SSH --> ModelServe["CLI 模型服务"]
  Runtime --> Model["模型运行时与服务商适配器"]
  UIHost --> Model
  ModelServe --> Model
```

## 目录职责

| 目录 | 职责 |
| --- | --- |
| `apps/vscode` | 工作区信任、编辑器状态、UI、Webview、编辑器工具和命令桥 |
| `apps/vscode-local` | UI 端模型设置、SecretStorage 和模型 RPC 服务端 |
| `apps/cli` | 终端、JSON Lines、ACP、权限和 SSH 适配 |
| `packages/harness` | Agent 循环、会话、策略、任务编排、工具、审批和变更记录 |
| `packages/model-host` | 模型执行、流式事件、脱敏和 RPC 服务 |
| `packages/comonad-model` | 服务商定义、通信协议、重试、超时和用量 |
| `packages/protocol` | 模型 RPC 消息、版本和额度限制 |
| `plugins/math`、`plugins/pdf` | 独立构建的插件，使用清单中声明的稳定 ID |
| `packaging/comonad-extension-pack` | 引用两个扩展 ID 的 VS Code 扩展包 |

应用负责组装共享库。
跨包导入使用显式声明的公开入口。
浏览器端通过 `@comonad/harness/browser` 使用纯函数，展示类型放在 `apps/vscode/src/shared`。
扩展点见 [Harness](./harness)，检查方法见[开发指南](/zh/development)。

## 选择入口

| 需求 | 入口 |
| --- | --- |
| 使用编辑器缓冲区、诊断和内联审查 | VS Code 工作区扩展 |
| 在脚本中执行一轮 | [`comonad run --json`](/zh/guide/cli) |
| 在终端持续对话 | `comonad chat` |
| 接入其他编辑器 | [通过标准输入输出使用 ACP v1](./acp) |
| 把凭据留在另一台机器 | [命令桥或 SSH](./hosts-and-transport) |

写入者释放会话后，终端和 ACP 可以打开同一份 CLI 历史。
VS Code 使用独立的存储目录。
模型桥只负责模型操作。
各处的信任决策见[安全与信任](./security)。
