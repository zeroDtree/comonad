# Web 客户端与 App Server

`comonad web` 在运行 harness 的同一个 Node 进程里提供浏览器客户端。
浏览器只是视图，状态、策略、工具、文件和密钥都归 Node 所有。

## 组成

| 单元 | 作用 |
| --- | --- |
| `@comonad/app-server` | 回环 HTTP + WebSocket 服务器：浏览器围栏、启动令牌与 Cookie、Peer、RPC 路由、可重放事件、静态托管 |
| `@comonad/host-node` | 与 CLI 共用的 Node 宿主：工作区路径、私有文件、信任记录、能力上限 |
| `@comonad/ui-chat` | 与编辑器 webview 共用的浏览器聊天客端：客端脚本、协议与样式 |
| `@comonad/harness` | Agent 内核：会话、策略、工具、审批与变更记录 |

## 监听与登录

`comonad web` 只绑定一个回环地址字面量（默认 `127.0.0.1`），端口由操作系统分配。
`--host` 拒绝通配地址、未指定地址和主机名；反向代理请用 `--trusted-host HOST[:PORT]` 放行其 authority。
`--tls-cert` 与 `--tls-key`（必须成对）用同一组路由提供 HTTPS，并让 Cookie 带上 `Secure`。

终端在标准输出打印一行登录 URL，里面带每次启动的令牌：`http://127.0.0.1:PORT/?token=…`。
只有 `GET /` 接受该令牌：验过后返回 `303`、签名 Cookie 与 `Location: ./`。
由于浏览器会把同一主机的 Cookie 发往所有端口，Cookie 名字带 authority 标签（`comonad-web-<hash>`）；
新登录会让浏览器仍在发送的同主机其它 `comonad-web-*` Cookie 过期。
Cookie 为 `HttpOnly; SameSite=Strict; Path=/`，签名受众包含 scheme、主机与端口。

## 浏览器围栏

每个请求和 WebSocket upgrade 在读取任何凭据之前先过围栏：

- `Host` 必须是回环字面量、监听绑定的字面量，或 `--trusted-host` 条目；
- 带 `Origin` 时，它必须与 `Host` 同 authority（按 Origin 的 scheme 解析 Host）；
- `Sec-Fetch-Site: cross-site` 一律拒绝。

被拒返回 `403`，受保护路由没有有效 Cookie 返回 `401`；两者都带 `Cache-Control: no-store`，且任何响应都不写 CORS 头。

## Peer 与权限

一次成功登录产生一个 Peer：`principal: owner`、`interactions: none`。
页面可以读会话、发提示、恢复或停止回合、取消任务；
它不能回答审批或提问、不能改信任、也拿不到服务商密钥。
决策类路由存在，但要求 `interactions: answer`；页面 Cookie 调用会得到 `403` 并写入审计。
本版本保留 `approval.decide`：审批在运行 `comonad web` 的终端里回答。
没有终端就没有应答者，审批结果为拒绝（`unavailable`），不会一直悬着。

## RPC 与事件

- RPC 为 `POST /api/<namespace>/<method>`，请求体 JSON `{ "args": … }`，响应 `{ result }` 或 `{ error: { code, message } }`。
  路由要求 Cookie、`application/json` 与显式参数校验；请求体有上限。
- 事件走 `/api/events` WebSocket。首条消息是 `{ type: "ready", protocol: 1, seq, client, host }`，之后每条都带单调递增的 `seq`。
  `?since=N` 重放缓冲内的事件，游标越界时改发 `resync`。
  上行 `{ "type": "ping" }` 得到 `pong`；其余上行被忽略，因为状态变更只走 RPC。
- 每个 Peer 的并发连接数有上限；慢客户端会被关闭，而不是无限缓冲。

## 静态资源与聊天客户端

给服务器一个构建好的客户端目录时，`/` 会在 Cookie 之后提供它。
有构建好的聊天客户端时，`/` 改为提供共享的聊天文档，每次加载生成新的脚本 nonce；目录内其余文件作为匿名资源提供，但仍先过围栏。
不会提供 map 文件，穿越路径返回 `403`，不带扩展名的 GET 回退到文档，客户端路由刷新后仍可用。
没有该目录时，服务器提供内置引导页，使用 nonce CSP。

聊天页与编辑器 webview 使用同一个客户端（`@comonad/ui-chat`）。
页面的消息经 `POST /api/chat/guest` 发往宿主；宿主用 `state`、`turns`、`models` 与流式消息回应，客端据此渲染。
页面可以发送、停止和切换会话，也会显示审批与提问卡片，但卡片上的按钮不能做出决定：决定来自运行 `comonad web` 的终端。

## 相关

- [安全与信任](/zh/architecture/security)
- [宿主与传输](/zh/architecture/hosts-and-transport)
- CLI 旗标：`comonad web [--no-open] [--port N] [--host ADDR] [--trusted-host H] [--tls-cert F --tls-key F]`
