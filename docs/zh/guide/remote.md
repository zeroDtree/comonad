# 远程与容器

如果代码在服务器上，模型请求要从笔记本发出，请在 VS Code 远程窗口打开项目，再选择 `local/…` 模型。
工作区扩展在服务器上运行工具，本地扩展从显示 VS Code 窗口的电脑连接模型。

如果只用 SSH 终端，请看[命令行的 SSH 模型桥接](/zh/guide/cli#在-ssh-客户端调用模型)。
终端与 VS Code 远程窗口使用不同的配置方式。

## 选择请求从哪里发出

安装 **Comonad Extension Pack**（`zeroDtree.comonad-extension-pack`）。
打开 Remote SSH、WSL 或 Dev Container 窗口后，在扩展视图核对安装位置。

| 位置 | 扩展 | 负责的工作 |
| --- | --- | --- |
| 工作区宿主 | `zeroDtree.comonad`（`workspace`） | 运行 Agent 和工具、保存会话、连接工作区扩展配置的模型 |
| 你的电脑 | `zeroDtree.comonad-local`（`ui`） | 按需管理本机服务商、凭据和模型连接 |

如果只从工作区宿主访问模型，安装工作区扩展就够了。
聊天菜单会合并两端可用的模型列表。

| 模型菜单示例 | 请求从哪里发出 |
| --- | --- |
| `local/custom:qwen3` | 显示 VS Code 窗口的电脑 |
| `remote/deepseek:deepseek-chat` | 运行工作区扩展的机器 |
| `deepseek:deepseek-chat` | 与显式指定 `remote/` 相同 |
| `auto` | 优先选密钥可用的本地模型，其次是本地列表中的第一项。本地列表为空时才使用工作区宿主。 |

表中的 ID 仅作示例。
请从[已配置的服务商](/zh/guide/models)中选择实际可用的模型。
如果只有某台机器有密钥或能访问端点，请明确指定模型。

## 不需要隧道

假设笔记本上有一个兼容 OpenAI 的服务，地址为 `http://127.0.0.1:3425/v1`。

1. 在显示 VS Code 窗口的电脑上运行 **Comonad Local: Open Model Settings**。
2. 填写端点，选择或输入模型 ID，然后保存。
3. 在远程聊天中选择对应的 `local/…` 模型，发送一条短消息验证连接。

本地扩展访问的 `127.0.0.1` 指向笔记本，无需设置 SSH `RemoteForward`。
如果把相同地址填入工作区扩展，它就指向工作区宿主自己的环回接口。
工作区服务商需要使用该宿主能直接访问的地址。

## 凭证

| 服务商 | 配置位置 | 凭据来源 |
| --- | --- | --- |
| 本机 | 客户端的 `~/.comonad-local/settings.json` | 本地扩展的 `SecretStorage` 或本机环境变量 |
| 工作区宿主 | 宿主的 `~/.comonad/settings.json` 和已信任的工作区设置 | 工作区扩展的 `SecretStorage` 或该宿主的环境变量 |

**Settings → Models → Local providers** 显示本机的服务商列表和密钥状态。
点一行即可进入本地扩展进行编辑。
只指定服务商 ID 时使用该服务商的 **Default model**，也可以按需选择其他模型。

密钥由读取它的扩展保管。
桥接传输模型引用、消息、工具定义和请求选项，本地扩展再把模型输入发往指定端点。
即使从本机连接，代码和聊天历史仍可能发送到外部 API。
也请核对[后台任务的模型选择](/zh/guide/models#指定后台请求使用的模型)。

## 本地桥接

电脑休眠、窗口长时间空闲或扩展宿主重启后，下次模型调用会尝试重连。
若 **Models** 显示断开，点 **Reconnect**，或运行 **Comonad: Reconnect Local Model Host**。
上次成功加载的模型会保留并标为过期，直到刷新成功。
在 VS Code 中，明确选择本地模型后仍需使用本地桥接。

保存或删除本机服务商、更换密钥、编辑本机设置文件，都会通知已打开的工作区扩展。
收到通知后，工作区扩展只刷新本地模型列表。
面板可在 60 秒内复用最近的结果。
如果改动尚未显示，点 **Refresh** 主动刷新。

若聊天暂停并显示 **Outcome unknown**，服务商可能已经收到请求。
先检查已有输出，再决定是否点 **Retry request…**。
重复发送可能再次计费。
详见[中断恢复](/zh/architecture/migration)与[故障排查](/zh/guide/troubleshooting)。

## 沙箱

命令能获得哪些隔离能力，取决于工作区宿主。
Linux 使用 `bwrap`，macOS 使用 `sandbox-exec`。
在远程窗口运行 `/status` 查看。
如果显示 **no OS sandbox**，VS Code 中只有 **No sandbox** 可以生效。
只读命令和测试命令仍需要操作系统提供隔离。
启用命令工具前，请先了解[没有 OS 沙箱时的限制](/zh/guide/safety#没有-os-沙箱)。

## 其他内容仍在远程

会话、决策日志和文件变更记录保存在工作区扩展的全局存储目录。
Hook 和 MCP 服务器都在工作区宿主启动。
切换到本地模型不会改变这些位置。

多根窗口默认使用第一个文件夹作为工作目录。
可在 Comonad 设置、`~/.comonad/settings.json` 或已信任项目的 `.comonad/settings.json` 中更改 `workingDirectory`。
请求修改代码前，请先确认当前工作目录。

## 下一步

- [模型](/zh/guide/models)介绍预设、API 格式和凭据。
- [宿主与传输](/zh/architecture/hosts-and-transport)说明模型请求如何经过桥接。
- [设置](/zh/reference/settings)列出工作目录、沙箱和服务商配置。
