# 在终端使用 Comonad

用 `run` 执行一次请求，用 `chat` 持续对话，也可以通过 [ACP](../architecture/acp) 接入编辑器。
CLI 与 VS Code 共用 Agent、工具和文件变更记录的实现。
两个应用各自保存会话和插件副本。

## 安装 CLI {#安装本地构建}

CLI 支持 Node.js 22.16 及以上的 22.x 版本或 Node.js 24 及以上版本，写入会话需要 `node:sqlite`。
从 v1.4.0 起，[GitHub Releases](https://github.com/zeroDtree/comonad/releases/latest) 提供 CLI 安装包。
下载同一版本的 `comonad-cli-<版本号>.tgz` 和 `SHA256SUMS`，放入空目录。

在 macOS 或 Linux 上，进入该目录运行以下命令。
校验通过后，npm 会安装 CLI 并下载两个分词器依赖。

```sh
grep '  comonad-cli-' SHA256SUMS | shasum -a 256 -c - &&
  npm install --global --prefix "$HOME/.local" --ignore-scripts ./comonad-cli-*.tgz
export PATH="$HOME/.local/bin:$PATH"
comonad --version
comonad --help
comonad-ssh --help
```

Linux 上可将 `shasum -a 256 -c -` 换成 `sha256sum --check -`。
如校验失败，请重新下载两个文件，并确认它们来自同一版本。

如需[从源码构建](/zh/development#打包与验证)，请在仓库根目录使用 Node.js 24 和 pnpm 11.9.0。
依次执行 `pnpm install --frozen-lockfile` 和 `pnpm release:local`，再进入 `dist/release/` 运行上面的安装命令。

进入一个小型项目，执行 `comonad config show`。
修改前先确认 `workspace`、`trusted` 和 `settings`。
同一台机器上的 CLI 和 VS Code 工作区扩展可能共用用户设置文件。
如需隔离测试，先把 `COMONAD_HOME` 设为项目外新建的私有目录，再添加服务商。
Comonad 会在该目录下创建 `.comonad/`。

## 连接模型

下面的命令会配置一个兼容 OpenAI Chat Completions 的自定义服务商。
`config provider` 会替换用户设置中的同名条目并选中新模型，请选一个未占用的小写 ID。
把示例地址换成不含查询参数和片段的 HTTP(S) 基础地址，把 `example` 换成实际的模型 ID。
通过环境变量提供 `LOCAL_MODEL_KEY`。

```sh
comonad config provider lab http://127.0.0.1:8080/v1 --model example --key-env LOCAL_MODEL_KEY
comonad model list --json
comonad run --json "请直接回复 OK，不调用工具。"
comonad chat
```

`model list` 离线列出每个生效服务商配置的默认模型。
下一条命令会实际发送请求，可能产生费用。
确认最后一个事件中有 `"status":"ok"` 后，再进入交互会话。

用 `comonad config model lab:example` 设置用户默认模型，或在 `run` 时传入 `--model lab:example` 为本轮指定模型。
修改配置后，重新启动已打开的 CLI 或 ACP 进程以读取新设置。

除非服务商显式指定 `keySource`，CLI 优先使用环境变量。
CLI 无法读取 VS Code SecretStorage。
在 POSIX 上，可通过管道把密钥管理器输出的单行密钥传给 `comonad config set-key lab`，为用户级服务商保存凭据。
密钥以明文保存在仅限当前用户访问的文件中，用 `comonad config delete-key lab` 删除。
使用相同基础地址的服务商可能共用该密钥。
在 Windows 上请使用环境变量和单次信任参数。

## 控制权限

CLI 默认不信任新工作区。
授权前先检查项目配置。
`--trust` 仅对本次调用生效，在 POSIX 上可用 `comonad config trust` 记住工作区，用 `comonad config untrust` 撤销。
用 `--cwd DIR` 选择其他工作区。

| 参数 | 在受信任工作区中的作用 |
| --- | --- |
| `--allow-write` | 在会话策略和审批范围内修改文件 |
| `--allow-shell` | 系统沙箱可用时启用沙箱命令和 Git 检查 |
| `--allow-network` | 按策略启用需要联网的工具 |
| `--allow-hooks`、`--allow-mcp` | 执行已配置的钩子或连接 MCP 服务 |
| `--allow-plugins` | 在 CLI 进程中加载项目 JavaScript，插件拥有整个进程的访问能力 |

受信任的交互会话可以在编辑前请求审批。
交互模式要求标准输入和标准错误都连接终端，且没有启用 `--json`。
管道、JSON 和 ACP 模式需要显式传入 `--allow-write` 才能编辑。
未得到答复的审批会被拒绝。
命令行参数无法突破更严格的会话策略。
禁用网络工具后，模型请求仍会把上下文发给服务商。
实际权限上限见[安全与信任](../architecture/security)。

## 继续会话

先执行 `comonad session list --json`，将 `SESSION_ID` 换成当前工作区已保存会话的 `id`。

| 状态 | 下一步 |
| --- | --- |
| `suspended: false` | 用 `comonad chat --session SESSION_ID` 重新进入会话，或用 `comonad run --session SESSION_ID --json "还剩哪些工作？"` 发送新提示 |
| `suspended: true` | 先检查上次结果。确定继续时执行 `comonad session resume SESSION_ID`，不要附加新提示 |
| 其他客户端正在写入 | 先关闭占用会话的客户端再打开，详见[单写者](../architecture/harness#单写者) |

在 `chat` 中可用 `/new` 新建草稿、`/fork` 创建分支、`/context` 查看上下文、`/resume` 恢复暂停的回合、`/exit` 退出。
按 Ctrl+C 取消。

对于已结束的回合，不附加新提示的 `session resume` 会进入交互会话，在非交互模式下则返回最后一条助手回复。
如果回合已暂停，即使指定 `--json` 也会**重试暂停的工作**。
上一次请求可能已经到达服务商。

## 使用浏览器客户端

`comonad web` 在同一个 Node 进程里提供本地浏览器客户端。
工作区、信任与 `--allow-*` 旗标与 `chat` 相同。

```sh
comonad web --no-open
```

终端会在标准输出打印一行登录 URL，用浏览器打开。
该 URL 带每次启动的令牌，请像对待密码一样保管。
监听只绑定 `127.0.0.1` 与由操作系统分配的端口，`--host` 只接受回环地址字面量。
`--tls-cert` 与 `--tls-key` 用同一组路由提供 HTTPS；`--trusted-host` 用于放行反向代理的 authority。

页面可以读取会话、发送提示、停止或恢复回合。
审批、提问、信任与服务商密钥都留在本终端：页面不能回答工具审批，没有终端时审批会被拒绝。
关闭浏览器不会终止回合，回合由 Node 进程持有。
围栏、Cookie 与事件见 [Web 客户端与 App Server](../architecture/web)。

## 读取 JSON Lines

`comonad run --json` 在标准输出中逐行写入事件，诊断信息进入标准错误。
也可以从标准输入读取提示，例如 `printf '%s\n' '概括当前目录' | comonad run --json`。
管道输入上限为 1 MiB，CLI 会去除首尾空白。
每个事件都带有 `version: 1`、`sessionId`、`turnId` 和 `type`。
列表命令的 JSON 输出为单个数组。

| 事件 | 如何处理 |
| --- | --- |
| `start` | 保存会话 ID 以便继续对话，按回合 ID 归组事件 |
| `delta`、`notice` | `text` 包含回复片段或单独的通知 |
| `tool` | 读取 `callId`、`name`、`state` 及可能出现的拒绝原因 `reason` |
| `approval`、`question` | 分别读取 `tools` 和 `decision`，或 `question` 和 `answered` |
| `end` | 每轮一次，包含 `status`、`exitCode`、`text`，暂停时另有 `outcome` |

| 退出码 | 含义 |
| --- | --- |
| 0 | 完成 |
| 1 | 执行失败 |
| 2 | 参数错误，可能在创建回合之前退出 |
| 3 | 工具调用被拒绝 |
| 4 | 已暂停，先检查 `outcome` 再决定是否恢复 |
| 130 | 已取消 |

### 用 Python 验证执行结果

下面的示例逐行读取事件，只打印一次最终文本，并保留 CLI 的退出码。
如果管道在收到 `end` 前关闭，请先检查会话再决定是否重试。

```python
import json
import subprocess
import sys

p = subprocess.Popen(
    ["comonad", "run", "--json", "Summarize this project."],
    stdout=subprocess.PIPE, text=True, encoding="utf-8",
)
end = None
for line in p.stdout:
    event = json.loads(line)
    if event["version"] != 1 or end is not None:
        raise ValueError("Unexpected event after end or unsupported version")
    if event["type"] == "end":
        end = event

code = p.wait()
if end is None or end["exitCode"] != code:
    sys.exit(f"Incomplete turn or invalid invocation (exit {code})")
print(end["text"], file=sys.stderr if code else sys.stdout)
if code == 4:
    print(end["sessionId"], end.get("outcome"), file=sys.stderr)
sys.exit(code)
```

## 安装 PDF 解析插件

```sh
comonad plugin list
comonad plugin install comonad-plugin-pdf
comonad plugin list --json
```

CLI 按插件 ID 管理 `~/.comonad/state/extensions/` 下的随包插件。
PDF 解析需要引用服务，默认关闭。
用 `comonad plugin uninstall comonad-plugin-pdf` 移除 CLI 副本。
公式渲染需要编辑器的聊天 Webview。

## 在 SSH 客户端调用模型

在本机安装 `comonad` 和 `comonad-ssh`，在远端 POSIX 主机上安装 `comonad`。
先在本机配置服务商，并验证远端 SSH 主机密钥。
服务端需要允许仅绑定回环地址的反向转发，`GatewayPorts` 应设为 `no` 或 `clientspecified`。

```sh
comonad-ssh --cwd /srv/project build-host -- --model local/lab:example --json "概括这个项目"
```

把 `build-host` 换成 OpenSSH 主机别名，把 `/srv/project` 换成远端绝对路径。
启动器会启动一个本机模型服务和一次远端 `run`。
如果登录环境的 PATH 中找不到命令，可在主机名前指定 `--local PATH` 或 `--remote PATH`。
`--` 后面的参数传给远端 CLI。
`local/` 选择客户端一侧的服务商，会话、工具和项目信任仍在远端。
命令行提示词可能出现在进程列表中，请勿放入密钥。
凭据流向见[宿主与传输](../architecture/hosts-and-transport)。

如在请求发出后断连，先查看 `end` 事件和远端历史。
结果未知时，服务商可能已经计费。
确定重试后，指定原工作区，并重新提供仍需授予的权限。

```sh
comonad-ssh --cwd /srv/project --resume SESSION_ID build-host -- --json
```

## 排查运行失败

| 现象 | 检查方法 |
| --- | --- |
| 找不到命令 | 在调用命令的终端执行 `command -v comonad`，核对 `PATH` |
| 模型列表为空 | 用 `config show` 确认配置目录和工作区。Comonad Local 使用独立配置 |
| 能列出模型但首轮失败 | 核对地址、模型 ID 和进程能否读取密钥变量。避免在日志中打印值 |
| `Chat requires a terminal` | 在自动化场景用 `run --json` 并传入提示词或管道输入 |
| 缺少 Shell 工具 | 检查信任状态、`--allow-shell`、会话策略及系统沙箱 |
| 看不到历史会话 | 检查当前目录与 `COMONAD_HOME`。VS Code 和 CLI 的历史相互独立 |

更多检查方法见[故障排查](/zh/guide/troubleshooting)。
