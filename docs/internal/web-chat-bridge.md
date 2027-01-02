# ChatBridge 适配器：协议契约与移植清单（剩余唯一大块）

> 目的：把 `@comonad/ui-chat` 的真实聊天客端（`chat.ts`）接进 `apps/web`。本文记录已摸清的协议形状，
> 供实现时逐项对照；写完一项即可用 Chrome 冒烟验证。

## 现状：聊天客端已接入（核心流程在 Chrome 里跑通）

- `apps/web/build.mjs` 产出 `markdown.js`、`composer.js`、`chat.js`、`chat-boot.js` 与 `chat.css`；`comonad web` 在 `dist/web/chat.js` 存在时以 `chatDocument` 渲染首页（nonce CSP，header 与 meta 交集可用），否则回退静态 `index.html` 轻量页。
- `apps/web/src/chat-boot.ts`：安装 `acquireVsCodeApi` 垫片 → `window.__comonadBridge.postMessage` POST `/api/chat/guest`；打开 `/api/events` WS，把 `{type:'chat', message}` 以 `window.postMessage` 交给 `chat.js`；重连后发 `{type:'resync'}`。
- 宿主适配器 `apps/cli/src/commands/web-chat.ts`（`WebChat`）：`state`（含 `card/pause/waiting/pendingDecisionIds/modes/approvals/sandboxes/generations/commands/skills/models/todos/taskBoard/recentChats` 等）、`turns`（`turnsOf` + `stepPayload`/`summaryMeta`/`quietReplies`/`restorePossible`）、`models`（`ctx.model.availableModels`）、流式 `text/reasoning/tool-start/tool-result/turn-start/turn-end/send-accepted/send-refused/notice/status/stop-ack/session-created/session-deleted/decision-counts/toggleHistory/search/loadOlder`；入站：`ready/resync/send/stop/switchSession/newSession/forkSession/setMode/setApproval/setSandboxMode/setReasoningEffort/setContextWindow/setModel/toggleHistory/search/loadOlder/resetTodos`。
- 审批/提问：适配器只**展示与撤回**卡片（`approval/approval-withdraw/question/question-withdraw`）；终端 TTY 是唯一应答者（`web.ts` 在请求与决定处调用 `chat.approvalAsked/approvalDecided/questionAsked/questionAnswered`）。页面发 `approve/answer` 只得到一条提示，不改变决定。
- **Chrome 实测通过**（`/tmp/chat-smoke.cjs`）：登录 → 聊天文档加载 → state 渲染（模型 pill “example · Auto”、模式 pill “Edit — change files; tests run in a scratch shell”）→ 在 composer 输入并回车 → 假模型流式回复 “REPLY-OK” 渲染进 `#messages` → 发送按钮恢复；**0 pageerror / 0 console 错误**。

## 仍未实现（在浏览器里点了只会忽略或给 `notice`）

- 菜单动作：`review`/`keepAll`/`undoAll`（给提示）、`regenerate`/`editPrompt`/`fork`(回合级)/`generate`/`setSwipe`/`deleteMessages`/`previewPlan`/`buildPlan`（忽略）、`renameSession`/`deleteSession`（忽略）、`resetTodos` 已接。
- `@` 提及与 `/` 命令的补全结果：`mentionQuery` 未应答（composer 的菜单不出结果）；`commands`/`skills` 的 state 字段已给（`/` 菜单能列）。
- 附件与图片发送（`send` 的 attachments 未处理；state 的 `attachments` 事件未发）；`search` 返回空列表；`attachments`/`attachment` 未接。
- 会话切换时的待决卡片重放（`postPendingApprovals/Questions`）未做；`switchSession` 后只在下次 `approval` 请求时展示。

## 接入步骤（每条都能单独验证）

1. ✅ **打包客端产物**（已完成）：`apps/web/build.mjs` 用 esbuild（browser iife）把 `packages/ui-chat/src/webview/{markdown,composer,chat}.ts` 与 `apps/web/src/chat-boot.ts` 打到 `apps/web/dist`，并拷 `chat.css`。
2. ◐ **文档**（app-server 侧已完成，CLI 未切）：`app-server` 的 `page` 渲染器覆盖静态 index，并已调好与聊天 meta CSP 的交集（`style-src` 需含 `'self'` 与 `'unsafe-inline'`、`font-src 'self'`）。收尾：`comonad web` 在 `apps/web/dist/chat.js` 存在时传入 `page: (ctx) => chatDocument({...})`（`assetScripts: ['/chat-boot.js']`），并默认把页面切到聊天；轻量页保留为回退。
3. ◐ **桥**：`chat-boot.ts` 目前只做 `installVsCodeApi('chat')`。要加 `window.__comonadBridge`：
   - guest → host：`POST /api/chat/guest { message }`（或按动作拆 RPC），宿主校验 `isChatGuestMessage`（在 `@comonad/ui-chat/shared/chat-protocol`）。
   - host → guest：宿主把每条 `ChatHostMessage` 发到事件流（`events.publish('chat', { message })`），页面收到 `msg.type==='chat'` 时 `window.postMessage(msg.message, '*')`（`chat.ts:7663` 的监听器）。
4. **宿主适配器**：新文件（建议 `apps/cli/src/commands/web-chat.ts`，在 `web.ts` 注册 RPC 并订阅 `app.ctx` 事件）。以下按消息列出宿主需要产出的形状。

## 宿主 → 客端（`chat.ts` 的 `case` 行号 / `chat-panel.ts` 的发送点）

| 消息 | 客端消费 | 宿主需要给的关键字段 | chat-panel 参考 |
| --- | --- | --- | --- |
| `state` | `chat.ts:7666`、`renderState()`（:7301） | 见下方字段表 | `chat-panel.ts:575-645` |
| `turns` | `:7778` | `sessionId, turns[], summary, firstTurnIndex, totalTurns, hasMore, running, quietReplies`；`turns[i]` 由 `turnsOf(transcript,0,notes)` 映射：`{index, live, sessionId, prompt, promptAttachments, references, referenceSpans, swipes, swipeId, continued, files, at, startedAt, endedAt, steps[]}` | `:840-940` |
| `models` | `:7708` | `models: [{id,label,modelId?}], setup` | `:1088` |
| `status` | `:7700` | `{ sessionId, card }`（一次模型往返后的上下文卡） | `:1648,:1669` |
| `text` / `reasoning` | `:7957` / `:7999` | `{ sessionId, text }` 流式增量 | `:1477-1480` |
| `tool-start` / `tool-result` | `:8005` / `:8033` | 见 `stepPayload`（`tool-start` 含 `callId,name,arguments`；`tool-result` 含 `output` 等） | `:1567,:1593` |
| `turn-start` / `turn-end` | `:7900` / `:8111` | `turn-start:{sessionId}`；`turn-end:{sessionId, stopped, steps[], at, startedAt, endedAt, files}`（`settledTurn(session)`） | `:2165,:2337` |
| `send-accepted` / `send-refused` / `send-finished` | `:7929-7933` | `{requestId}`；`send-refused` 可带 `{refused:true}` | `:2162` |
| `notice` / `command` | `:7846` / `:7840` | `{ sessionId?, text }` | `:1628` |
| `approval` / `approval-withdraw` | `:8077` / `:8080` | 审批卡：`{ id, sessionId, calls, reason, remember? }`；撤回 `{ ids, decision }` | `:1836` |
| `question` / `question-withdraw` | `:8083` / `:8086` | `{ id, sessionId, question, options, multi }`；撤回 `{ ids, answered }` | `:1896` |
| `decision-counts` | `:8089` | `{ waiting }` | `:385` |
| `stop-ack` | `:8095` | `{ ok, running }` | — |
| `session-created` / `session-deleted` | `:7908-7911` | `{ sessionId }` | `:297` |
| `changes` | `:7751` | `{ sessionId, files, reviewed }`（journal 变更） | `:1399` |
| `task-board` | `:7756` | `{ board }` | `:1728` |
| `toggleHistory` | `:7733` | `{ sessions, sessionTotal, historyScope }` | — |
| `search` / `mentionResults` / `attach` 等 | 视需要 | 可先回 `notice` 说明浏览器端暂不支持 | — |

### `state` 字段表（来自 `chat-panel.ts:575-645`，客端 `renderState()` 会读）

`type:'state'` + `card, suspended, pause, waiting, pendingDecisionIds, running, runningSessionId, sessionId, workspace, mode, approval, network, sandbox, sandboxMode, remote, display, toolCard, autoCollapseProcess, promptFoldLines, reasoningEffort, reasoningEffortResolved, thinking, contextWindow, windowTokens, modelWindow, modes[], approvals[], sandboxes[], generations[], commands[], skills[], model, modelLabel, modelReady, setup?, setupHint, sessionModel, localHost, historyScope, todos[], taskBoard?, sessions?, sessionTotal?`

宿主可直接用的 harness 导出/服务：`MODE_LABELS/APPROVAL_LABELS/SANDBOX_LABELS/GENERATION_LABELS/GENERATION_TRIGGERS`、`contextCardOf`、`turnsOf`、`listSessions`、`userSkills`；`ctx.settings.get(session)`、`ctx.host.sandboxKind()`、`ctx.commands.suggestions()`、`ctx.model.describe/known/localStatus`、`ctx.agent.todos(id)`、`ctx.orchestrator.board(session)`、`ctx.model.windowFor?/agent.windowFor(session)`。

需要从 `chat-panel.ts` 移植的纯函数（都在其闭包内或文件内）：`splitChoices`, `cardOf`, `pausedTurn`, `decisionCounts`, `recentChats/history`, `modelFacts`, `modelDestination`, `sessionRunning`, `stepPayload`, `summaryMeta`, `promptAttachmentMeta`, `restorePossible`, `quietRepliesPayload`, `settledTurn`。

## 客端 → 宿主（`ChatGuestMessage`，约 55 种；先实现左列）

`ready` → 发 `state`+`models`+`turns`+`changes`+`task-board`；`switchSession {id}`；`newSession`；`send {requestId,sessionId,text,references?,attachments?}` → `send-accepted` → `turn-start` → 流 → `turn-end`；`stop {sessionId}` → abort → `stop-ack`；`setMode/setApproval/setSandboxMode/setReasoningEffort/setModel`（写 `ctx.settings`，再发新 `state`）；`review`/`keepAll`/`undoAll`（journal/checkpoints）；`toggleHistory`/`search`；`focusState`/`historyVisibility`（忽略即可）。
**审批/提问**：页面 `interactions: none`，`approve`/`answer` 必须被拒绝（宿主回 `notice` 或忽略）；卡片仍由宿主发 `approval`/`question` 展示，终端 TTY 决定后再发 `approval-withdraw`/`question-withdraw`。web 宿主现有事件 `approval.request|decided`、`question.request|answered` 已含所需数据。

## 验证方式（已有基础设施）

- `pnpm --filter @comonad/web build && pnpm --filter @comonad/cli build`，用 `COMONAD_CHROMIUM="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"` 与 `apps/vscode/node_modules/playwright-core` 驱动页面：无 `pageerror`，输入框 `#input`（composer.js 接管）可打字，发送后 `#messages` 出现流式文本，`[end]` 后稳定；`/tmp/web-smoke.cjs` 的写法可直接扩展。
