# 在终端使用 Comonad

CLI 与 VS Code 工作区扩展共用 Agent、工具策略和文件变更记录。
两者各自保存会话和插件副本。
第一次运行时，建议选择一个小型工作区和自己控制的模型服务。

## 安装本地构建

可以使用 Node.js 22.16 及以上的 22.x 版本，或 Node.js 24 及以上版本。
在仓库根目录[构建安装包](/zh/development)，再从本地 tarball 安装。
npm 会下载两个公开的分词器依赖。
以下命令适用于 macOS 和 Linux，安装目录归当前用户所有。

```sh
npm install --global --prefix "$HOME/.local" --ignore-scripts ./dist/release/comonad-cli-*.tgz
export PATH="$HOME/.local/bin:$PATH"
comonad --version
comonad --help
```

## 连接模型

示例假设已有一个兼容 OpenAI Chat Completions 的服务。
请把 URL 和模型名换成实际值，通过环境变量或密钥管理器提供 `LOCAL_MODEL_KEY`。

```sh
comonad config provider lab http://127.0.0.1:8080/v1 --model example --key-env LOCAL_MODEL_KEY
comonad model list
comonad run "概括这个目录的用途"
comonad chat
```

`config provider` 会更新用户设置并选中新模型。
之后可用 `comonad config model lab:example` 切换。
`comonad config show` 和 `model list` 均可离线运行。
`COMONAD_HOME` 指向包含 `.comonad/` 的目录。
想使用隔离配置时，先把它指向空的私有目录，再添加服务商。

除非服务商显式指定 `keySource`，CLI 会优先使用环境变量。
在 POSIX 系统上，可将密钥管理器输出的单行密钥通过管道传给 `comonad config set-key lab`。
用 `comonad config delete-key lab` 删除已存密钥。
在 Windows 上请使用环境变量和单次信任参数。

## 控制权限

CLI 默认不信任新工作区。
先检查项目配置，再决定是否授权。
`--trust` 仅对本次调用生效。
`comonad config trust` 记住当前工作区，`comonad config untrust` 撤销这项授权。
可用 `--cwd DIR` 指定工作区。

| 参数 | 在受信任工作区中的作用 |
| --- | --- |
| `--allow-write` | 允许在会话策略和审批范围内修改文件 |
| `--allow-shell` | 按策略启用沙箱命令和 Git 检查 |
| `--allow-network` | 按策略启用需要联网的工具 |
| `--allow-hooks`、`--allow-mcp` | 运行已配置的 Hooks 或连接 MCP 服务 |
| `--allow-plugins` | 在 CLI 进程中加载项目 JavaScript，插件拥有整个进程的访问能力 |

交互终端可以在修改文件前请求审批。
脚本需要显式授权，未得到答复的审批会被拒绝。
参数无法突破会话策略或宿主限制。
模型请求仍会将上下文发给选定的服务商。
启用可执行的集成前，请阅读[安全与信任](/zh/architecture/security)。

## 继续会话

```sh
comonad session list --json
comonad session resume SESSION_ID
comonad run --session SESSION_ID --json "概括还需处理的改动"
```

在 `chat` 中可以使用 `/new`、`/fork`、`/context`、`/resume` 和 `/exit`。
按 Ctrl+C 可取消操作。
非交互式 `session resume` 没有新提示词时，会返回上一条助手回复，或继续已暂停的回合。
桥接断开时，原请求可能已到达模型服务商。
请先检查会话，再决定是否重试。

## 读取 JSON Lines

`comonad run --json` 的 stdout 每行输出一个 JSON 对象。
每个事件都有 `version: 1`、`sessionId`、`turnId` 和 `type`。
每轮以 `start` 开始，中间可出现 `delta`、`notice`、`tool`、`approval` 和 `question`，最后只输出一次 `end`。
实时展示时拼接增量，读取完整结果时使用 `end.text`。
诊断信息写入 stderr。
列表命令的 JSON 输出为单个数组。

| 退出码 | 含义 |
| --- | --- |
| 0 | 完成 |
| 1 | 执行失败 |
| 2 | 参数错误，可能在创建回合之前退出 |
| 3 | 工具调用被拒绝 |
| 4 | 已暂停，先检查 `outcome` 再决定是否恢复 |
| 130 | 已取消 |

编辑器接入请用独立的标准输入输出连接启动 [`comonad acp`](/zh/architecture/acp)。

## 安装 PDF 解析插件

```sh
comonad plugin list
comonad plugin install comonad-plugin-pdf
comonad plugin uninstall comonad-plugin-pdf
```

CLI 按原始 ID 管理 `~/.comonad/state/extensions/` 下的随包插件。
PDF 解析需要引用服务，默认关闭。
公式渲染需要编辑器的聊天 Webview。

## 在 SSH 客户端调用模型

本机安装 `comonad` 和 `comonad-ssh`，远端 POSIX 主机安装 `comonad`。
先在本机配置服务商，并验证远端 SSH 主机密钥。
SSH 服务端须允许仅绑定回环地址的反向转发，`GatewayPorts` 使用 `no` 或 `clientspecified`。

```sh
comonad-ssh --cwd /srv/project build-host -- --model local/lab:example --json "概括这个项目"
```

该命令启动一个本机模型服务和一次远端 `run`。
若登录环境的 PATH 中没有对应命令，可在主机名前加 `--local PATH` 或 `--remote PATH`。
命令行提示词可能出现在进程列表中，请勿放入密钥。
详见[宿主与传输](/zh/architecture/hosts-and-transport)。

如果连接在请求发出后中断，请先查看 `end` 事件和远端历史。
结果未知时，服务商可能已经计费。
确定要重试暂停的回合时，请指定原工作区，并重新提供仍需授予的权限。

```sh
comonad-ssh --cwd /srv/project --resume SESSION_ID build-host -- --json
```
