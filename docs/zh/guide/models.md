# 模型

Comonad 初始没有配置任何 provider。**工作区扩展**在打开工作区的宿主上运行远程模型，
**Comonad Local** 在显示 VS Code 窗口的电脑上运行本地模型。聊天菜单会合并两边的模型目录。

## 添加 provider

1. 打开 **Settings → Models**，选择 **User** 或受信任的 **Workspace**，点 **Add provider…**。
   聊天中的 **Configure model**、**Model → Configure a provider…** 和命令
   **Comonad: Configure Model Provider** 也会打开同一个向导。
2. 选择在哪里发起模型请求。选 **Comonad Local** 会打开[本地设置](#本地桥接)。
   选工作区宿主时，先核对标题里的保存范围，再选预设或兼容 OpenAI Chat Completions、Anthropic Messages 或 Gemini 的自定义端点。
3. 核对 provider ID 和 base URL。可在密码框输入密钥、使用已配置的环境变量，或稍后再补密钥。
   选择 provider 的 **Default model**。如果获取列表失败，可手填模型 ID。
   只指定 provider ID 时会用它的默认模型，仍可选择其他模型。
4. 确认模型用在哪些聊天。**Save provider only** 保留当前选择，`auto` 仍可能选中新 provider。
   若有 **Use only in this chat**，可只改当前聊天的模型。
   **Set as the User default** 或 **Set as the Workspace default** 会影响继承该默认值的聊天。
   provider 本身保存在向导所示的文件中。
5. 用 **Comonad: Open Chat**（`Cmd+Alt+C` / `Ctrl+Alt+C`）打开聊天，核对选择后发送提示词。
   成功获取模型列表不代表聊天请求已经成功。

## 编辑 provider 或密钥

在 **Settings → Models** 打开 provider 行，核对宿主、作用域和端点后再点 **Set key** 或 **Forget key**。
如果改过 URL，先保存或放弃修改。取消密码输入或留空会保留原密钥。
确认 **Forget key** 会影响同一作用域下共用该端点的 provider。其他来源的密钥仍可能生效。

**Refresh** 刷新模型列表。**Advanced · Provider JSON and status** 显示当前层的 JSON 及实际生效的 provider 状态。
若要给摘要等后台任务单独指定模型，依次选 provider 和模型，再点 **Save routing**。未设置的路由沿用聊天模型。

## 预设

| 预设 | Base URL | 密钥 |
| --- | --- | --- |
| DeepSeek | `https://api.deepseek.com` | `DEEPSEEK_API_KEY` |
| OpenAI | `https://api.openai.com/v1` | 在 setup 流程中保存 |
| Anthropic | `https://api.anthropic.com` | 在 setup 流程中保存 |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta` | `GEMINI_API_KEY` / `GOOGLE_API_KEY` |
| OpenRouter | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` |
| GLM（智谱） | `https://open.bigmodel.cn/api/paas/v4` | `ZAI_API_KEY` / `ZHIPUAI_API_KEY` / `GLM_API_KEY` |
| Kimi（月之暗面） | `https://api.moonshot.cn/v1` | `MOONSHOT_API_KEY` / `KIMI_API_KEY` |
| MiMo（小米） | `https://api.xiaomimimo.com/v1` | `MIMO_API_KEY` |
| Qwen（DashScope） | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `DASHSCOPE_API_KEY` |
| OpenCode Go | `https://opencode.ai` | `OPENCODE_API_KEY` |
| Custom | 任意兼容的 base URL | 在 setup 流程中保存 |

表格未覆盖的说明：

- Kimi 国际站 base 是 `https://api.moonshot.ai/v1`。两站 key 不通用。
- MiMo Token Plan 使用地区 base；在条目上覆盖 `base`。
- Qwen 也支持 workspace 地区 base。
- OpenRouter 的模型 ID 含 `/`，也可能含 `:` 后缀。
- GLM-5.3 与 GLM-5.4 始终思考。`/models` 不可用时使用内置 catalog。
- OpenAI 与 Anthropic 没有默认 `keyEnv`。可在向导中填写环境变量名，或将密钥保存在 VS Code。

provider 相关设置键见[设置](/zh/reference/settings#模型)。

## Wire

**wire** 是一种 API family：OpenAI Chat Completions、Anthropic Messages 或 Gemini。
同一个 origin 可以同时提供多种 wire。
模型 catalog 标明每个模型的 family，该 family 决定使用哪条 wire。

OpenCode Go 把 `claude-*` 走 Anthropic Messages API，把 `deepseek-*` 走 Chat Completions。
provider 未声明其 family 的模型会从菜单中隐藏，并以明确错误拒绝。

provider 条目上的 `"wire"` 可为自定义网关钉死一条 wire。
`"timeouts"` 覆盖 connect、idle 与 progress 时钟。
静默的流会以带阶段名的 `timeout` 失败。

窗口、输出上限和思考档位按字段合并：条目覆盖、端点列表、provider 内置表。
见[设置](/zh/reference/settings#模型事实从哪来)。

## 本地与远程引用

| 引用 | 请求在哪里发出 |
| --- | --- |
| `local/<provider>[:<model>]` | 你的电脑，经 Comonad Local Model Host |
| `remote/<provider>[:<model>]` | workspace 宿主 |
| 裸 `provider[:model]` | 远程宿主 |
| `auto` | 优先选择密钥可用的本地模型，其次为本地列表首项。没有本地模型时使用工作区宿主 |

没有 provider 时，`auto` 不可运行。

远程 provider 的密钥存在 workspace 扩展的 `SecretStorage`。
`keyEnv` 读取拥有该 provider 的宿主环境。
本地 provider 的密钥存在本地扩展的 `SecretStorage`。
远程扩展只发送 model ref、messages、tools 和 options。
本地宿主自己解析 provider、endpoint 和 key。

本地 provider 位于 `~/.comonad-local/settings.json`。
它们不会出现在远程的 `~/.comonad/settings.json`。
见[远程与容器](/zh/guide/remote)。

## 本地桥接

在 **Settings → Models → Local providers** 中点一行即可编辑对应的本地 provider，
也可运行 **Comonad Local: Open Model Settings**。多个环境变量名按优先顺序填写，用逗号分隔。
点 **List models** 获取建议，用 `↑`、`↓` 和 `Enter` 选择，也可手填 ID。
关闭本地设置标签页前请保存。保存失败时草稿会保留，按提示修正后重试即可。

已选的本地模型仍由本机处理。未安装 Comonad Local 或版本不兼容时，聊天会提供 **Find extension** 或
**Check for updates**。电脑休眠或宿主重启后，下一次模型调用会尝试重连。

如果 Models 页报告断开：

- 使用该页的 **Reconnect**，或
- 从命令面板运行 **Comonad: Reconnect Local Model Host**。

断开不会删除本地模型行。
它们保持可见并标记为 stale，重连后重新可用。

在 **Comonad Local: Model Settings** 中保存或删除、设置或遗忘密钥，或手改 `~/.comonad-local/settings.json`，都会通知已打开的远程窗口。
远程侧只重新读取本地 catalog。
通知无法送达时，60 秒刷新和 Models 页的 **Refresh** 仍是回退。

## 内置插件

Markdown math（KaTeX）随 Comonad 提供，首次运行默认安装。
在 **Settings → Plugins** 中禁用或卸载。
该决定会被记住。

PDF documents 保持可选。
从 **Settings → Plugins → Install… → PDF documents** 安装。

## 下一步

- [聊天](/zh/guide/chat) — 模型菜单与会话选择
- [远程与容器](/zh/guide/remote) — 哪个扩展拥有哪个宿主
- [设置](/zh/reference/settings) — `model`、`providers`、`modelRoutes`
