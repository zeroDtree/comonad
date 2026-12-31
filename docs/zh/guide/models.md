# 模型

在 VS Code 中运行 **Comonad: Configure Model Provider** 即可接入第一个模型。
新安装的 Comonad 没有预先配置服务商。
终端用户请看[命令行配置](/zh/guide/cli)。

配置时先区分三个选择。

| 选择 | 决定什么 |
| --- | --- |
| 请求宿主 | 哪台机器连接端点并提供凭据 |
| 服务商配置（provider） | 连接使用的端点、API 格式和默认模型 ID |
| 聊天模型 | 下一条消息使用哪项服务商配置、发给哪个模型 |

## 添加 provider

1. 在 **Comonad: Open Settings → Models** 选择 **User** 或已信任的 **Workspace**，点 **Add provider…**。
   聊天中的 **Configure model** 和 **Model → Configure a provider…** 也会打开这个向导。
2. 选择能访问端点的机器。
   选 **Comonad Local** 会打开[本地设置](#本地桥接)。
   若选工作区宿主，请核对向导标题中的保存范围，再选择[预设](#预设)或自定义端点。
3. 先核对服务商 ID 和基础 URL，再在密码框输入密钥，或使用环境变量，也可稍后补上。
   保存之前，向导可能会用该密钥获取模型列表。
4. 选择服务商的 **Default model**。
   如果列表加载失败，手动输入服务商给出的准确模型 ID。
   只指定服务商 ID 时会用这个默认模型，其他模型仍可单独选择。
5. 确认哪些聊天应使用该模型。

| 工作区向导中的选项 | 结果 |
| --- | --- |
| **Save provider only** | 保留现有选择。`auto` 仍可能选中新服务商。 |
| **Use only in this chat**（若可用） | 仅覆盖当前聊天的模型。 |
| **Set as the User default** 或 **Set as the Workspace default** | 修改默认值，影响继承该值的聊天。 |

即使只在当前聊天使用模型，服务商配置仍会写入向导所示的文件。
运行 **Comonad: Open Chat**，核对输入框里的模型，发送“请只回复 OK”这样的简短消息。
成功获取列表只能说明端点返回了模型清单，仍需验证聊天请求。

## 编辑 provider 或密钥

在 **Settings → Models** 打开服务商所在行。
核对宿主、配置范围和端点后，再选 **Set key** 或 **Forget key**。
如果修改过 URL，请先保存或放弃修改。
取消密码输入或留空会保留原密钥。
忘记密钥会影响同一范围内共用该端点的服务商，环境变量等其他来源仍可能提供密钥。

修改配置后，点 **Refresh** 重新获取列表。
**Advanced · Provider JSON and status** 同时显示当前层的 JSON 和实际生效的服务商状态。
若列表无法加载，先核对端点和模型 ID，再决定是否切换服务商。
连接问题见[故障排查](/zh/guide/troubleshooting)。

### 指定后台请求使用的模型

在 **Models** 为相应任务选择服务商和模型，点 **Save routing**。
没有单独指定的任务沿用聊天模型。
例如，`modelRoutes.compaction` 负责摘要，`modelRoutes.dangerReview` 负责[危险命令复核](/zh/guide/safety#危险命令)。
在把项目上下文或命令文本发给另一家服务商之前，请核对目标端点。

## 预设

| 预设 | Base URL | 密钥 |
| --- | --- | --- |
| DeepSeek | `https://api.deepseek.com` | `DEEPSEEK_API_KEY` |
| OpenAI | `https://api.openai.com/v1` | 在配置向导中保存 |
| Anthropic | `https://api.anthropic.com` | 在配置向导中保存 |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta` | `GEMINI_API_KEY` / `GOOGLE_API_KEY` |
| OpenRouter | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` |
| GLM（智谱） | `https://open.bigmodel.cn/api/paas/v4` | `ZAI_API_KEY` / `ZHIPUAI_API_KEY` / `GLM_API_KEY` |
| Kimi（月之暗面） | `https://api.moonshot.cn/v1` | `MOONSHOT_API_KEY` / `KIMI_API_KEY` |
| MiMo（小米） | `https://api.xiaomimimo.com/v1` | `MIMO_API_KEY` |
| Qwen（DashScope） | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `DASHSCOPE_API_KEY` |
| OpenCode Go | `https://opencode.ai` | `OPENCODE_API_KEY` |
| Custom | 任意兼容的基础 URL | 在配置向导中保存 |

### 端点差异

- Kimi 国际站地址是 `https://api.moonshot.ai/v1`。两站密钥不通用。
- MiMo Token Plan 使用地区端点，可在配置中覆盖 `base`。
- Qwen 支持按工作区选择地区端点。
- OpenRouter 的模型 ID 含 `/`，也可能含 `:` 后缀。
- GLM-5.3 和 GLM-5.4 将关闭推理的请求映射为最低推理档位。`/models` 不可用时使用内置模型列表。
- OpenAI 与 Anthropic 没有默认 `keyEnv`。可在向导中填写环境变量名，或将密钥保存在 VS Code。

服务商配置字段见[设置](/zh/reference/settings#模型)。

## Wire

Wire 指请求使用的 API 格式。
配置自定义端点时，`wire` 应与端点实际支持的格式匹配。
Comonad 支持 OpenAI Chat Completions、Anthropic Messages 和 Gemini。

有的网关在同一地址提供多种 API。
例如，OpenCode Go 通过 Anthropic Messages 发送 `claude-*` 请求，通过 Chat Completions 发送 `deepseek-*` 请求。
服务商的模型列表会标明每个模型所属的系列。
Comonad 会隐藏并拒绝无法确定请求格式的模型。
自定义网关可以用 `wire` 固定一种格式。

用 `timeouts` 分别设置连接、空闲和进度超时。
报错中的 `timeout` 会标明哪个阶段超时。
上下文窗口、输出上限和推理档位按字段确定，手动配置优先于端点列表，端点列表优先于内置表。
详见[模型信息来源](/zh/reference/settings#模型事实从哪来)。

## 本地与远程引用

| 引用 | 请求在哪里发出 |
| --- | --- |
| `local/<provider>[:<model>]` | 你的电脑，经 Comonad Local Model Host |
| `remote/<provider>[:<model>]` | 工作区宿主 |
| `provider[:model]`（无前缀） | 工作区宿主，本地窗口也遵循此规则 |
| `auto` | 优先选择密钥可用的本地模型，其次为本地列表首项。没有本地模型时使用工作区宿主 |

如果请求必须从指定的机器发出，请固定选择 `local/…` 或 `remote/…` 模型。
没有配置任何服务商时，`auto` 无法发送请求。
Comonad Local 使用客户端的 `~/.comonad-local/settings.json`。
工作区扩展读取自己的[分层设置](/zh/reference/settings)。
两个扩展各自使用 VS Code 的 `SecretStorage`，并从各自的环境读取 `keyEnv` 指定的变量。
示例见[远程与容器](/zh/guide/remote)。

## 本地桥接

1. 运行 **Comonad Local: Open Model Settings**，或在 **Settings → Models → Local providers** 中选择一行。
2. 按优先顺序填写环境变量名，用逗号分隔。
   点 **List models** 获取建议，用方向键和 `Enter` 选择，也可手填模型 ID。
3. 关闭本地设置标签页前请保存。
   保存失败时，保留当前草稿，按提示修正字段后重试。

本地桥接断开后，已选的本地模型仍由本机处理。
本地扩展缺失时，聊天会提供 **Find extension**，版本不兼容时会提供 **Check for updates**。
如果休眠或重启后列表过期，请尝试[重新连接](/zh/guide/remote#本地桥接)。

## 内置插件

Markdown math（KaTeX）随 Comonad 提供，首次运行默认安装。
在 **Settings → Plugins** 中禁用或卸载。
该决定会被记住。

**PDF documents** 为可选插件。
从 **Settings → Plugins → Install… → PDF documents** 安装。

## 下一步

- [聊天](/zh/guide/chat) — 模型菜单与会话选择
- [远程与容器](/zh/guide/remote) — 哪个扩展拥有哪个宿主
- [设置](/zh/reference/settings) — `model`、`providers`、`modelRoutes`
