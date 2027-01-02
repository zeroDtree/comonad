# Web 客户端：已落地的切片与剩余工作（记录）

> 对应计划 `comonad-web.md`（2027-01-01 实现）。VitePress 构建排除本目录。
> 这里记录**已经写进代码并测试过**的行为、与计划的偏差，以及还没做的部分。

## 已实现

| 单元 | 位置 | 内容 |
| --- | --- | --- |
| `@comonad/app-server` | `packages/app-server/` | 零外部依赖的 loopback 服务器：浏览器围栏、启动令牌、authority 绑定 Cookie、Peer、RPC 路由表、可重放事件 Hub、最小 RFC 6455 WebSocket、内置引导页、静态托管（`staticRoot`）；可选 TLS（`tls: { cert, key }`） |
| `@comonad/host-node` | `packages/host-node/` | 从 `apps/cli` 抽出的 Node 宿主：`NodePaths`、`NodeHost`、`startHarness`、`PrivateFiles`、`accessFor`/`READ_TOOLS`；`startHarness` 在 `prepareState()` 之后调用 `ensureStateSchema(host.storage.root)` |
| `@comonad/ui-chat` | `packages/ui-chat/` | 从 `apps/vscode` 抽出的浏览器客端：`src/webview/*`（chat/settings/review/file-review/composer/markdown/math/…）、`src/shared/*` 协议、`resources/{chat,settings,review,file-review}.css`；`src/host/chat-document.ts` 是共享的聊天 HTML 文档模板（`chatDocument({nonce, cspSource, cspExtra, style, assetStyles, script, markdown, composer, assetScripts})`，`apps/vscode/src/ui/chat-panel.ts` 的 `chatDocument()` 现为薄包装）；`exports` 逐项声明子路径指向 TS 源；`apps/vscode` 全部改从 `@comonad/ui-chat/*` 导入，esbuild 从该包打包 webview 并把 CSS 拷回 `apps/vscode/resources/` |
| `@comonad/web` | `apps/web/` | 浏览器客户端：esbuild 出 `dist/{index.html,app.js,app.css}`（轻量页，回退用）与 `dist/{chat.js,composer.js,markdown.js,chat-boot.js,chat.css}`（共享 `@comonad/ui-chat` 客端；`comonad web` 默认提供它）；`chat-boot.ts` 安装 `acquireVsCodeApi` 垫片并把 guest 消息 POST 到 `/api/chat/guest`、把事件流的 `chat` 消息 `postMessage` 给客端（断线重连后发 `resync`）；`app.css` 映射 `--vscode-*` 主题变量；`src/shim.ts` 提供垫片（`getState/setState` → `sessionStorage`） |
| WebChat 适配器 | `apps/cli/src/commands/web-chat.ts` | 宿主侧 ChatBridge：`state`/`turns`/`models`/流式事件/审批与提问卡片；`handle()` 接 `chat.guest` RPC；`approvalAsked/Decided`、`questionAsked/Answered` 由 `web.ts` 的 TTY 处理器调用；审批/提问的 `approve`/`answer` 只回提示 |
| `comonad web` | `apps/cli/src/commands/web.ts`、`main.ts`、`build.mjs` | 启动 NodeHost + harness + app-server；TTY 负责审批/提问；RPC：`bootstrap.get`、`session.list`、`session.create`、`turn.start`、`turn.resume`、`turn.cancel`、`approval.decide`（仅 answer 权限，v1 恒 409）；旗标 `--no-open --port --host --trusted-host --tls-cert --tls-key`；`apps/cli/build.mjs` 先跑 `apps/web/build.mjs` 并把 `apps/web/dist` 拷到 `dist/web`，`web.ts` 在 `dist/web/index.html` 存在时以它为 `staticRoot`（否则回退内置页） |
| 凭据 | `PrivateFiles.webCookieSecret()` | Cookie 签名密钥：POSIX 下 `~/.comonad/state/web-cookie.key`，0600、仅属主；Windows 仅内存 |

### 行为要点

- **监听**：`--host` 只收 loopback literal（`127.0.0.1`/`::1`/mapped）；`0.0.0.0`、`::`、`localhost` 一律启动报错；默认 `127.0.0.1`、`--port 0`。
- **令牌**：每次启动 32 字节随机；只在 `GET /?token=` 交换：有效 → `303` + `Set-Cookie` + `Location: ./`；无效 → `401`。不落盘、不进日志（除 stdout 打印的那一行）。
- **Cookie**：名字 `comonad-web-<sha256(scheme|host|port) 前 8 位>`；HMAC-SHA256；`HttpOnly; SameSite=Strict; Path=/; Max-Age`（默认 7 天）；TLS 时 `Secure`；交换时把请求带来的同主机其它 `comonad-web-*` 过期（上限 16）。
- **源栅栏**（先于凭据，覆盖页面、API、WS upgrade）：`Host` ∈ loopback literal（任意端口）/ 监听 bind literal / `--trusted-host`；`Origin` 必须同 authority（Host 按 Origin 的 scheme 解析）；`Sec-Fetch-Site: cross-site` 拒绝；拒绝 403、未认证 401，均 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`；无任何 CORS 头。
- **Peer**：一次登录一个 Peer，`principal: 'owner'`、`interactions: 'none'`。`approval.decide` 注册为 `interactions: 'answer'`：页面调用 403 + 审计 `forbidden/interactions`。
- **RPC**：`POST /api/<ns>/<method>`，`{args}` → `{result}`；要求 Cookie、`application/json`、显式参数校验；请求体上限 512 KiB。
- **事件流**：`/api/events` WS。首条 `{type:'ready', protocol:1, seq, client, host}`，其后单调 `seq`；`?since=N` 重放，越界 `resync`；`{type:'ping'}` → `pong`；每 Peer 8 条连接上限；64 KiB 消息 / 1 MiB 发送缓冲上限，慢客户端关闭（1013）。
- **审批/提问（TTY）**：终端串行提示；非 TTY fail-closed（deny / 空答案）并发布 `approval.decided{decision:'unavailable'}`、`question.answered{answered:false}`。事件：`turn.delta|notice|end`、`tool.started|completed|denied`、`approval.request|decided`、`question.request|answered`；文本经 `SecretRedactor`。
- **`turn.resume`**：仅用于已暂停会话；先 `openSession(id, { recover: host.trusted() })` 再 `harness.resume(...)`（恢复由宿主按信任决定，页面不能要求）。
- **TLS**：`--tls-cert`/`--tls-key` 成对出现；读一次 PEM；Cookie 加 `Secure`；`origin`/`wsOrigin` 变 `https`/`wss`。
- **静态托管（`staticRoot`）**：`/` 在 Cookie 之后提供该目录的 `index.html`（CSP `script-src 'self'`、`style-src 'self'`、`font-src 'self'`、`connect-src 'self' <ws>`，`no-store`、`nosniff`、`Referrer-Policy: no-referrer`）；目录内文件作为匿名资源（仍先过围栏，`Host` 不对照样 403）；`.map` 404；`..`/`%2e%2e`/NUL 403；扩展名缺失的 GET 回退到文档（需 Cookie）。
- **页面**：内置引导页（临时，等 `apps/web` 替换）：nonce CSP（`default-src 'none'`、script/style nonce、`connect-src 'self' <ws>`、`frame-ancestors 'none'`、`base-uri 'none'`、`form-action 'none'`）、`no-store`、`nosniff`、`Referrer-Policy: no-referrer`；只用 `textContent`。

### Phase 1 安全基线（已落地部分）

- **`HostAccess` 统一**：`apps/vscode/src/host/vscode.ts` 现在提供 `access`（getter，随信任/沙箱变化）：`ro/ro_plan` 恒有，`rw/rw_plan` 需受信，shell 能力需 `host.sandboxKind() !== 'none'`（`shell_rw` 还需受信）；`network: trusted()`；`denyReadPaths` 含 `~/.comonad`、工作区 `.comonad`、`.env`、`**/.env`；`hooks/mcp/projectPlugins` 为 true（沿用这些服务的 trusted 闸门，不改变现有行为）。harness 的 `constrainPolicy`/`hostAllows` 因而在 VS Code 侧真正生效：未信任工作区不能再靠会话/设置放宽到写入或 shell。
- **`SessionOwnershipStore`**：`packages/harness/src/services/session-ownership.ts` 导出接口，`services/sqlite-ownership-store.ts` 私有实现（`DatabaseSync`/`Database` 名称与 `process.getBuiltinModule` 差异都关在这一个文件里）；测试 `tests/session-ownership-store.test.ts`。
- **状态 schema 版本**：`packages/harness/src/lib/state-schema.ts`（`STATE_SCHEMA_VERSION`、`readStateSchema`、`assertStateSchema`、`ensureStateSchema`、`migrateStateSchema` 与迁移锁）；`host-node` 的 `startHarness` 调用 `ensureStateSchema`，更高版本的状态会被拒绝写入；测试 `tests/state-schema.test.ts`（含并发迁移子进程）。
- **Credentials seam（部分）**：`packages/harness/src/lib/credentials.ts`（`credentialRef`、`maskCredential`、`resolveCredential`、`describeCredential`/`describeCredentialValue`；描述只给 `configured/writable/masked`，绝不返回值）；模型服务改为经 `resolveCredential` 每次请求解析；`tests/credentials.test.ts` 断言遮蔽、空值视为缺失、引用校验，以及 `plugin-api` 运行时没有任何导出。
- harness 根新增导出：`HostStorage`、`SandboxKind`、`credentialRef`/`resolveCredential`/`describeCredential`/`maskCredential` 等。

## 测试

- `packages/app-server/tests/*.test.cjs`（31）：围栏、Host 解析、Cookie、事件 Hub、RPC、令牌交换、跨端口清理、`interactions`、请求体上限、WS ready/重放/resync/拒绝/连接上限/关闭、静态托管（匿名资源、CSP、穿越 403、`.map` 404、SPA 回退需 Cookie、`page` 渲染器替换静态 index 并取新 nonce）。
- `apps/cli/tests/web.test.ts`（3 e2e）：真实 CLI + 假模型 SSE：登录→bootstrap→会话→回合流式→`turn.end ok`；Host/Sec-Fetch-Site 403；页面审批 403；`--host 0.0.0.0` 拒绝；TLS 旗标必须成对；SIGINT 130；并断言夹具密钥不出现在页面、bootstrap/会话响应和事件里（B10）。
- `packages/harness/tests/{session-ownership-store,state-schema,credentials}.test.ts`，随 harness 全套（791 项）通过。
- `packages/ui-chat`：`check-types`（host + 两个 webview tsconfig）；`apps/vscode` 的 79 项 node-tests 通过，esbuild 构建 webview 与 CSS 拷贝通过。
- **真实浏览器验证**：`apps/vscode` 加了 `playwright-core` devDependency；用系统 Chrome 跑 `COMONAD_CHROMIUM="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" node --test ui-tests/webviews.test.cjs`，**35 项全过**（chat/settings/review/file-review/markdown/composer 客端从新包位置加载、无未捕获错误），证明抽包与 `chatDocument` 抽取没有回归。
- **`apps/web` 冒烟（Chrome headless + 假模型）**：登录 URL → 页面加载 → 显示 `Workspace: … · trusted: yes · sandbox: macos · model: configured` → 状态 Connected → 输入并发送 → 流式收到 `hello` 并以 `[end] ok` 结束 → 新建会话出现在列表；无页面脚本错误。
- 根检查：`pnpm check-types`、`pnpm lint`、`pnpm check-boundaries`、`pnpm check-artifacts`、`node --test scripts/tests/*.test.mjs`（15）全绿。

## 与计划的偏差

1. 令牌在进程存活期内可重复交换（每次铸造新 Peer）；Peer 只在内存，重启后需重开终端打印的 URL。
2. Windows 的 Cookie 密钥仅在内存。
3. CSS 随 `ui-chat` 迁移，由 `apps/vscode` 构建时拷回 `resources/`（运行时路径不变）；未把 `resources` 纳入 `ui-chat` 的 exports。
4. `--public-url` 未做（`--trusted-host` 已有）；Claude 式 loopback 多客户端信箱未做。
5. 没有 `apps/web` 包；`comonad web` 仍服务内置引导页。

## 还没做（计划剩余项）

- **Phase 4 / `apps/web`（核心已接入，子项见 `web-chat-bridge.md`）**：`comonad web` 默认以 `chatDocument` 提供共享聊天客端，`apps/web/src/chat-boot.ts` 桥接 `/api/chat/guest` 与事件流，宿主适配器 `apps/cli/src/commands/web-chat.ts` 提供 `state/turns/models/流式事件/审批与提问卡片`；Chrome 实测输入→流式回复通过。未接：review/keep/undo、rename/delete 会话、regenerate/edit/swipe、附件、`mentionQuery` 补全、search 结果（详见 `docs/internal/web-chat-bridge.md`）。
- **Phase 1 / H2 Credentials seam（剩余部分）**：`describe`/`resolve` seam 已有；插件运行时拿到的是 cordis 上下文，未做密钥能力隔离；`Host.secret` 仍是宿主接口。
- **Phase 1 / H4 `UnknownOutcome`（剩余部分）**：`agent.ts` 的 `sealInterrupted` 已对"已开始、无结果"的工具调用补一条 "runtime stopped … inspect before retrying" 的合成结果（不重放）；未做显式状态命名与 needs-review 界面。
- **Phase 1 / H5**：审批结果词汇仍为 `allow|always|deny`（已有 fail-closed 默认与 `approvalResponse: never`）；`allowed-once/rejected/cancelled/unavailable` 命名与 `callId` 关联未改。
- **B 清单**：B12（设置写上限——Web 端尚无设置 RPC）、B14（UI 渲染在 apps/web 之后）、B15（见 H4）、B16 的 web×CLI 并发用例、B17 的其它写路径、B18（外链/打开文件在 UI 之后）未做/未测。
- 契约 fixtures（`@comonad/ui-chat/tests/fixtures`）未建立。
- 文档：`docs/architecture/web.md`、`docs/zh/architecture/web.md`、CLI 指南的浏览器客户端一节已写并经 `pnpm docs:build`（54 页 / 3341 链接）验证；README（两语言）工作表与 CHANGELOG 的 Unreleased 条目已补。
