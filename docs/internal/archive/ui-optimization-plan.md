# Comonad 聊天与设置 UI 评审及优化计划

> 这是实施前的检查清单。复核当前界面请对照[聊天](../../zh/guide/chat.md)、[模型配置](../../zh/guide/models.md)和[设置参考](../../zh/reference/settings.md)。
> 重跑交互测试可按[开发指南](../../zh/development.md)准备无头浏览器。

基于 `1.3.1`，提交 `3d61bce`，2026-12-31。
本文保留实施前的复现结果，源码行号链接固定在上述基线。请结合[实施与验收记录](./ui-implementation.md)和[两套参考产品的设计取舍](./ui-reference-review.md)查看目前的行为。
[打开离线布局草图](./ui-layout-preview.html) 可切换场景、宽度和明暗主题。

## 结论与优先级

最值得先解决的是**用户看到的内容、当前操作的对象、最终写入的内容能否一致**。
聊天结束后可能少显示最后一段，设置表单则可能在一次普通编辑中丢掉原有配置。
这些问题会直接影响用户对回答、授权和修改结果的判断。

| 顺序 | 当前障碍 | 应达到的结果 |
| --- | --- | --- |
| P0 内容与操作对象 | 末段漏绘、引用误选、草稿跨会话、配置跨层、凭据目标含糊 | 用户看到完整回复，只把选定的内容发给指定会话，只修改确认过的资源和字段 |
| P1 核心任务可达 | 模型不可用时反复提示添加、审批入口不明确、窄栏裁切、设置切换后失效 | 从当前问题一步到对应修复入口，短窗口也能读、发、审，键盘能完成相同任务 |
| P2 阅读与维护 | 工具过程与正文争夺空间，说明太长，同类控件反馈不同 | 高频操作更易扫读，详细依据按需展开，主题与不同语言下行为一致 |

P0 作为建议的发布阻断项，P1 进入下一轮体验迭代，P2 在前两轮稳定后推进。
优先级按潜在损失、可恢复性和受影响任务排序，没有用模拟样本推断发生率。

### 范围和证据

- **回放** 指在本机无头 Chromium 153 中执行仓库的 `chatDocument`、`settingsDocument`、本机模型 HTML、已构建 Webview 脚本与实际样式，模拟 `acquireVsCodeApi` 和宿主消息，检查 DOM、可访问性树、布局及发出的请求。
- **代码** 指沿 Webview、宿主和共享内核追踪的行为或风险，仍需扩展宿主集成测试。
  下文的复现均不使用真实密钥和模型，不写用户配置，不代表已发生真实错投、丢档或密钥变更。
- **建议** 包括布局阈值、验收数字、阶段和交互文案。
  它们是本次评审提出的候选方案，仍需在实际 VS Code 主题、缩放与用户任务中验证。

主审范围为聊天侧栏和编辑器共用的 Webview、Settings 三组九页、Comonad Local 独立模型设置。
同时检查了标题栏、原生配置向导、内置聊天 `@comonad`、斜杠命令和文件审查的交接。
终端 `chat` 和 `config` 是[独立命令入口](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/cli/src/main.ts#L20)，本轮只考虑术语和作用域的一致性。
未实测 VS Code 原生弹窗、远程连接、完整审查编辑器、终端、读屏器或真实用户完成时间。

### 先看四条任务路径

| 用户意图 | 当前路径与断点 | 建议路径 |
| --- | --- | --- |
| 第一次聊 | 空态、模型按钮和底部都谈添加服务商，进入向导后还会写默认模型 | 选择请求位置 → 添加并注明保存层 → 分别确认凭据与目录状态 → 回到原草稿，由用户发送 |
| 引用代码后读回答 | `@` 检索、引用、流式步骤、答案、变更列表分属不同状态 | 输入时只接受当前查询，结束时核对最终文本，正文保留阅读位置，审查入口独立可达 |
| 决定能否执行工具 | 模式、审批、沙箱在输入区，网络与规则在 Policies，暂停原因可能被简化为审批 | 就地展示调用对象、原因和授权范围 → 允许一次或拒绝，另设明确的本聊天规则选项 → 可回看实际结果 |
| 修改模型或设置 | 默认值、当前层和会话覆盖共用表单，本机模型又打开独立面板 | 先看到当前聊天实际值和来源 → 选择写入层 → 编辑该层 → 确认生效时间并返回原会话 |

## 一、聊天界面

### 保留的交互

保留 VS Code 原生单行标题栏的历史、选择消息、设置、新会话四个入口，以及限定焦点的 `Cmd+N` 和选区引用 `Cmd/Ctrl+L`。
已有[标题栏和快捷键回归测试](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/test/extension.test.ts#L1228)明确了这些约束。

继续使用 CodeMirror 的原子引用、撤销、输入法处理和长文本附件。
保留历史分页、用户上滚后暂停跟随、Latest、单卡展开、三种显示形式、计划预览、任务图和子会话返回。
审查仍由现有 Review 与逐文件编辑器处理，聊天只负责显示摘要和交接。

### C1　P0　结算后仍要显示完整答复

**回放**　在 Rendered 模式下依次发出 `turn-start`、两段 `text`「第一段」「末段」和一个含完整文本的 `turn-end`。
最后两条紧邻，等待 120 ms 后正文仍只有「第一段」。
这证明界面漏绘，不能据此判断存储中的消息丢失。

[宿主合并流式消息](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/chat-panel.ts#L1283)使用 24 ms 窗口。
[绘制函数](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/chat.ts#L5216)有 50 ms 节流，[追加文本](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/chat.ts#L5297)会先刷新前一段。
[结算](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/chat.ts#L5513)普通刷新后清掉 `live`，仅凭步骤数增加才重画，延迟回调已没有目标。

**改法与验收**　在释放当前回合之前强制提交末帧，取消旧定时器，以宿主结算结果校对相同步数下的内容与顺序。
分别回放 0、24、49、51 ms 间隔，覆盖尾部代码围栏、中文、工具交错、停止和隐藏后恢复。
同一轮实时可见文本、复制出的原文和重载后的语义内容一致，旧回调不能写入下一轮。

### C2　P0　发送、引用和草稿绑定到正确的会话

**回放**　在 B 写草稿，推送 A 的 `state` 与 `turns`，输入区仍保留 B 的文字。
输入 `@a` 得到 `aa.ts`，继续键入 `b` 并立即按 Enter，实际插入 `@aa.ts`。
另一次在首个结果到达前输入 `@abc` 并按 Enter，发出了 `references: []` 的普通消息。

**代码**　[查询变更](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/chat.ts#L7585)重置选中下标但保留旧列表，[Enter](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/chat.ts#L7684)在无结果时透传。
[切换会话](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/chat.ts#L6620)收起了菜单，[提交](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/chat.ts#L8272)在等附件后读取当前输入，`send` 不带会话标识。
[宿主](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/chat-panel.ts#L1840)检查当前会话后还会等模型及附件，再次读取活动会话，存在目标变化的窗口。

| 改动 | 可测验收 |
| --- | --- |
| 草稿按会话与视图暂存，包含文字、引用范围、附件和光标。新会话先分配临时标识，创建成功后映射 | A/B 往返不串内容。侧栏和面板同时开，另一视图的回合开始不能清空当前草稿 |
| 点发送时固定草稿版本、目标和请求 ID，附件按该版本完成。宿主验证目标，回执只清对应版本 | 慢读附件或慢取凭据时切换聊天，不能投到新聊天。拒发后恢复原草稿，不覆盖后来键入的文字 |
| 查询一变即废弃旧候选，显式区分检索中、无匹配、出错。检索中 Enter 不提交也不选旧项，Esc 可退出并按原文发送 | 模拟 120–500 ms 延迟及乱序，`@ab` 不会选到 `aa.ts`。保留全角 `＠`、中文组词、精确 `/help`、`$` 技能和粘贴纯文本语义 |

引用候选还应直接标明“仅路径信息”“选中行快照”“文件夹概览”。
整文件引用与范围引用传给模型的内容不同，已发送引用的失败、被预算裁掉、快照时间应可通过键盘读取。
现有语义见[聊天指南](../../zh/guide/chat.md#引用)。

### C3　P1　窄窗口优先保住正文和当前操作

下表记录模拟主题、13 px 基础字号下的 CSS 像素。
数值用于重放定位，实际字体和宿主样式会改变绝对位置。

| 回放条件 | 观察结果 | 设计目标 |
| --- | --- | --- |
| 320 × 640，无服务商 | 欢迎卡的添加按钮可用，底部提示可视宽 292，内容宽 391，底部按钮完全在裁切区外 | 空聊天只保留一处主引导，已存在聊天只显示一条可换行的修复提示 |
| 360 × 680，本机断连并带错误详情 | Reconnect 的左边缘在 x=489，用户只看到被截断的原因 | 短原因与按钮优先，技术详情可展开，按钮不参与省略 |
| 280、300、320、360、420、560、800 宽 | 在测试组合下 More 的右边缘均越界约 33。Execute + Whitelist 在 320 宽时 Sandbox 也越界约 16 | 弹层按实际边界翻转或偏移，留 8 px 安全边距，触发器提示在菜单打开时让位 |
| 320 × 520，8 条待办、10 个文件、短草稿 | 底区高 439，正文只剩 81 | 短窗口先折成带计数的待办和变更摘要，正文建议至少 160 px |
| 同上再输入 16 行 | 底区高 620，正文盒仅 18，Send 起点 y=522，已离开当前视口 | 输入区内部滚动，保留发送或停止、待审批和 Review，整页无需滚动找按钮 |

[底部结构](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/chat-panel.ts#L3730)将待办、删除、变更、附件、输入、模型、生成、策略和通知放在同一区域。
[底部样式](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/resources/chat.css#L2826)分别限制列表与编辑器，没有约束总高。
[普通菜单](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/resources/chat.css#L3501)从左边缘展开，最小宽 170 px，[通知](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/resources/chat.css#L3782)整行禁止换行。

**建议布局**　用容器实际宽高分配空间。
先固定发送或停止与可读的策略摘要，再分配输入和可展开列表，剩下的高度给滚动正文。
长附件、变更与待办共享一个展开区，短窗自动收拢时保留计数和用户原有折叠偏好。
在约 320 px 宽时允许模型与发送分行，不能把风险状态完全藏进 More。
宽面板给正文设置可读行宽，代码及表格可局部横滚。

### C4　P1　让审批、提问和重试各有明确入口

**回放**　380 × 650 中上滚阅读旧回合后收到审批。
可视消息区高 521，审批卡在 y=1331。
入口仍写着 `↓ Latest`，用户难以判断任务正在等自己。
已有[跟随逻辑](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/chat.ts#L942)和[内联审批卡](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/chat.ts#L5594)值得保留。

**代码**　[聊天快照](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/chat-panel.ts#L528)用 `Boolean(session.cursor)` 代表暂停。
[底部通知](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/chat.ts#L6437)统一显示等待审批和 Resume。
[内核暂停路径](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/packages/harness/src/services/agent.ts#L2394)还包括模型未发出、结果未知。
已有进行中回合时，[Resume 会直接返回](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/chat-panel.ts#L2540)。

| 真实状态 | 用户看到的下一步 | 验收 |
| --- | --- | --- |
| 正在等审批或回答 | “1 项待审批”或“待回答”，点击定位并聚焦卡片 | 不强拉滚动，不自动同意。其他聊天在历史行标记，处理或撤销后清除计数 |
| 之前中断的工具审批 | “继续审核”重新呈现调用和范围 | 在线审批和重载后的审批均只有一个可操作实例 |
| 模型请求未发出 | 显示原因及重连或重试 | 操作与宿主能力一致，运行时不出现无效 Resume |
| 请求结果未知 | “结果未知，重试可能重复请求”，由用户决定 | 不自动重试，断连与审批信息不互相覆盖 |

**授权边界**　当前卡片的 Always allow 只说明会加一条规则。
[正常回合](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/packages/harness/src/services/agent.ts#L2420)由首个调用[推导规则](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/packages/harness/src/lib/policy.ts#L881)并写入 Session，规则可能含通配符。
[恢复路径](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/packages/harness/src/services/agent.ts#L1309)只把选择转换成是否允许，[内置聊天](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/participant.ts#L69)的解释也不同。
显示宿主生成的确切规则、作用域、覆盖哪些调用和撤销入口。
默认突出“仅本次”和“拒绝”，将长期选项明确命名为“本聊天记住此规则”。
无法兑现时隐藏该选项，测试多调用、拒绝、取消、恢复与规则回读。

### C5　P2　压缩过程信息，保留判断结果的证据

- **回合**　一条短答复中已同时出现 Process、Thought、工具卡、耗时、Hide process、时间戳和多个图标。
  保留一处稳定的“过程 · 1 次工具 · 9 秒”折叠入口，正文优先，失败工具、待处理事项、计划和摘要不随成功过程隐藏。
  尊重用户已有的展开、预览、自动收起与 Raw / Token 偏好。
- **工具卡**　[工具标题和摘要](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/resources/chat.css#L1849)与耗时争夺单行，320 px 下可同时截断动作和路径。
  优先显示动词、文件名和结果，次行保留可复制路径或命令。
  拒绝、中断、运行中均配文字标记，长命令保留完整查看方式。
- **修改与恢复**　[变更列表](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/chat.ts#L6729)把“编辑器未保存”和“外部已改”放在悬停提示里。
  建议直接显示异常文件数，批量操作标明数量，保留 Review 到逐文件审查的跳转。
  删除回合明确只删消息，编辑重发另列是否恢复文件，Shell 改动不承诺可回滚。
- **历史、计划和任务图**　保留本工作区筛选、正文搜索和父子会话返回。
  历史列表增加运行、待处理、草稿标记。
  Build 前说明目标模式和模型，Stop 明确停止本回合，另列仍在运行的后台任务。
  缩小窗口、切换子会话或退出选择模式后恢复阅读位置和焦点。

## 二、设置界面

### 信息架构和首屏

现有 [Setup、Chat、Extend 三组九页](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/settings-panel.ts#L1745)、搜索、可调侧栏、顶部作用域和使用主题变量的表单可以保留。
[首次打开默认 Agent](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/settings.ts#L24)，而模型需要用户先配置。
建议从无模型入口进入时直达 Models，普通重开恢复上次页，带明确目的的入口优先定位目标字段。

| 分区 | 当前任务与问题 | 推荐调整与验收 |
| --- | --- | --- |
| Setup · Models | 已添加服务商、本机列表、默认模型、路由、高级 JSON 顺排。1024 × 760 样本中默认模型行靠近首屏底部 | 首屏先说明下一轮模型、来源、请求主机、可用性与修复入口。路由和 JSON 按需展开，已配用户无需滚过两组列表即可换模型 |
| Setup · Policies | 能力、网络、规则、审批、响应、沙箱按执行顺序展示，960 × 700 样本中面板内容高约 2118 px | 保留六段顺序，顶部列出本轮/下轮的有效摘要和跳转。危险组合持续提示，同一操作的拒绝原因可直达对应规则 |
| Chat · Agent | 工作目录、超时、模型上下文、压缩和预算聚在一起，长提示淹没基本值 | 常用值先列，限制条件按需展开。明确秒、毫秒、令牌及各项 0 的含义，补到 UI 显示方式的链接 |
| Chat · UI | Display 和 Agent 的 Context 使用相似选项，影响对象不同 | 标为“你看到的消息”和“模型收到的内容”。提供短例子，切显示形式不改模型输入或发送新请求 |
| Chat · Prompts | 同页编辑静态前缀和查看当前聊天的组装消息，编辑与只读视图易混 | 分成“编辑模板”和“预览本聊天”，显示数据所属会话和刷新时点。保留拖动与上下移按钮，说明预览与最终裁剪的关系 |
| Extend · MCP | 列表、表单、原始 JSON、运行状态分散，表单有丢字段风险 | 每行带来源、运行状态、工具数或错误。表单与 JSON 共享草稿，分开“已写入”和“重载失败”，见 S2 |
| Extend · Plugins | 配置文件、安装、开关与依赖树混在长说明中。插件启禁按插件配置文件规则执行 | 在操作处显示实际 `cordis.yml` 目标与受影响依赖，区分插件动作与普通设置项。信任状态改变后目标跟随刷新 |
| Extend · Subagents | 四维预算、并发、调度、通知及逐角色授权较密 | 首屏解释继承来源与并发上限。按角色过滤，保留已有效的 Read-only / Write / Test 信息，区分授权上限与当前可用能力 |
| Extend · Tools | 已有开关、排序、令牌开销及未提供原因，仍需跨页排查 | 按“当前可用／未提供”筛选。对 Tools 总开关关闭、网络或模式限制分别直达 Prompts / Policies，不自动放宽限制 |

### S1　P0　分开写入层、实际生效值和会话身份

**代码**　[设置快照](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/settings-panel.ts#L423)包含合并配置、会话配置及服务商原始层。
[表单取值](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/settings.ts#L1197)在 User 与 Workspace 下读同一个合并对象。
[标量写入判断](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/settings-panel.ts#L308)也引用生效值。
用户查看 User 时可能看到 Workspace 值，并误判保存是否成功。

另有一条需要集成验证的路径。
在 User 页缓存聊天 A，切换到已有的 B，两个聊天都存在时[订阅条件](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/settings-panel.ts#L1206)可能不推送新快照。
[切 Session、保存与重置](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/settings-panel.ts#L770)没有携带目标聊天 ID，可能界面仍显示 A、实际修改 B。
覆盖清单只取 `session.settings` 的键，遗漏[独立保存](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/packages/harness/src/services/settings.ts#L1077)且[重置会清除](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/packages/harness/src/services/sessions.ts#L1652)的 `contextForm`、`reasoningEffort`、`contextWindow`。

**建议**　顶部显示“正在编辑 · 当前聊天〈标题〉”或目标文件。
字段分开呈现本层值、继承来源、被谁覆盖和下一轮实际值。
例如用户层为 Read，工作区为 Edit，会话为 Plan，在 User 页应能看到“本层 Read，当前聊天使用 Plan”。
切入 Session 时获取新快照，未确认身份前不可写，提交携带会话 ID 和修订号，宿主拒绝过期请求。
将 Reset chat 改为“清除本聊天的设置覆盖”，列出影响并支持逐项恢复继承。

**验收**　以三层不同值、无工作区、未信任、无聊天、仅改推理或窗口、A/B 快速切换和旧消息迟到逐一测试。
回读三个持久化目标，仅指定对象变化。
重置后不删聊天或文件，显示的覆盖数和实际清除数一致。

### S2　P0　MCP 保存不得改写其他字段或其他层

**回放**　为 B 设置 `writeTools`、`exclude`、`overrides`，只把超时从 3000 改成 9000。
抓到的 `saveMcp.json` 只剩 `enabled`、`command`、`args`、`timeoutMs`。
这三项是[有效配置](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/packages/harness/src/services/settings.ts#L557)，并非无用数据。

**代码**　[表单重建整行并整表提交](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/settings.ts#L2741)，[宿主整键保存](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/settings-panel.ts#L1065)，[普通设置按整键覆盖](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/packages/harness/src/lib/settings-file.ts#L119)。
若 User 有 A、Workspace 有 B，选 User 新增 C 时从生效列表 B 出发，可能把 B+C 写回 User，覆盖 A。

**改法与验收**　以目标层原始记录作为编辑基线，按字段显式增删改，切换传输类型时明确提示哪些字段将失效。
继承行须明确选择“在本层创建覆盖”后才复制，区分整键覆盖和服务商按 ID 合并。
表单、JSON、删除和重名保存走同一份草稿。
测试回读必须为 User=A+C、Workspace=B，超时以外未触碰的字段深度相等，连接失败也不丢输入。
另审查路由、权限、预算和工具布局是否存在同类型的整组回写。

### S3　P0　保护草稿，明确凭据对应的端点

| 证据 | 触发与影响 | 改法和验收 |
| --- | --- | --- |
| 回放 · [Provider 编辑](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/settings.ts#L2586) | 在 User 修改 URL，切换 Workspace 后点保存，请求携带 `scope: workspace`。模拟失败后再推原状态，URL 退回旧值，未保存标记消失 | 草稿绑定资源、层、会话及版本。换行、换层、跨页、刷新和面板内关闭统一提供保存、放弃、继续编辑。仅匹配的成功回执可清标记 |
| 代码 · [手动保存状态](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/settings.ts#L63)及[通用回执](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/settings.ts#L3426) | 编辑器共享 `pendingSave`，结构化 Provider 和 MCP 表单未纳入同一离开检查，其他成功消息可能提前清标记 | 即时项显示保存中、已保存或失败，显式编辑器固定显示目标和操作。请求带操作 ID，保存期间继续编辑、乱序回执、系统刷新都要保留最新草稿 |
| 代码 · [主面板 Set key](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/settings-panel.ts#L860) | 表单已改 URL 但未保存，发出的密钥操作仅带 ID 和层，宿主按原生效端点存储 | 端点有未保存修改时先保存或放弃，再展示主机、端点与目标层。由宿主重新核验，仍用原生密码输入和 SecretStorage |
| 代码 · [本机密钥存储](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode-local/src/model/keys.ts#L60) | 本机 Set key 提交空串会走删除分支，主面板则报空值 | 统一空输入和取消不更改原凭据。只有明确 Forget 才删除，确认时展示端点。用内存替身验证写入和删除次数 |
| 回放 · [本机表单](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode-local/src/webview/model-settings.ts#L163) | 编辑已有项后收到带校验错误的 `draft`，未保存标记消失且 Save 禁用。两个环境变量名再次提交变成一个逗号字符串 | 校验失败保留草稿和重试，密钥回执独立更新。数组按多个变量名往返，保留顺序，测试首个缺失、第二个存在的情况 |

工作台强制关闭或重载时不能只依赖自制关闭按钮拦截。
可恢复的非敏感草稿需单独设计生命周期。
不将凭据、请求头、环境变量值、附件或完整会话写入诊断、预览和持久化页面偏好。

### S4　P1　作用域切换、查找和窄布局

| 回放与依据 | 建议的完成条件 |
| --- | --- |
| Models 从 Workspace 切到 Session，提供方与隐藏的 `select` 可用，真正可见的搜索框禁用。[增强选择器](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/settings.ts#L927)生成的输入未包含在[按 ID 判定的白名单](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/settings.ts#L1263) | 按字段能力控制整个组合框。Session 可选具体模型，不能改服务商资源。异步模型目录刷新后状态相同 |
| MCP 由 User → Session → User，Add 和 Reload 仍禁用。共享页只在进入 Session 时批量禁用 | 每次根据目标层和业务条件重算，覆盖九页往返及动态重绘。只读仍能看详情和复制，保留真正因未信任或运行中而禁用的动作 |
| 修改 Providers JSON，搜索 Command timeout 后点跨页结果，结果和所有面板都隐藏。[结果跳转](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/settings.ts#L556)先清界面，再触发[离开拦截](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/settings.ts#L251) | 先决定能否离开，再提交导航。取消后原编辑器、查询或结果始终有一处可见，焦点有去处，草稿完整 |
| 搜索 Provider ID 可命中隐藏编辑器，点精确结果后字段仍不可见。侧栏折叠时 Cmd+F 被拦截，搜索仍隐藏。深滚 Policies 后切 Models，样本中 `scrollTop` 仍为 1110 | 搜索用可定位字段索引，结果能展开对应折叠项，缺少资源时先选服务商。折叠时打开临时搜索。按页记滚动位置，首次进页从顶部开始 |
| 500 × 720，Session 有三项覆盖并收到错误，`#save-status` 宽为 0，Reset chat 被截。360 宽时 Session 按钮也在可视区域外。[窄屏样式](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/resources/settings.css#L2150)仍然使用单行隐藏溢出 | 以主内容宽度切换双行作用域栏，第二行容纳目标和覆盖数。错误贴近字段并有常驻摘要，紧凑导航保留搜索。360、500、640 宽三层均可定位 |
| 960 × 700，Models 内容宽 808、滚动宽 945。单独试用 `border-box` 后仍溢出 99 px，再限制[透明原生选择器](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/resources/settings.css#L2212)尺寸与定位后横溢出消失 | 将盒模型和隐藏控件约束一起修复，核查[通用下拉框最小宽度](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/resources/settings.css#L598)的优先级。整页不横滚，长表格与代码仅在自身容器内滚动 |

### S5　P1　模型状态、路由与 Comonad Local

[聊天宿主](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/chat-panel.ts#L1091)能区分无配置、模型不可用和缺密钥。
[欢迎区](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/chat.ts#L4294)、[底部](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/chat.ts#L6404)和[模型标签](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/chat.ts#L6691)却多用添加服务商引导。
本机断连时还可能同时出现重连和新增两个动作。

| 状态 | 主操作 | 保护条件 |
| --- | --- | --- |
| 尚无服务商 | “配置模型”后选择本机或工作区宿主 | 说明请求位置和配置写入层，保留 `/help` 和草稿。未安装本机扩展时说明安装入口 |
| 已有服务商，缺密钥 | 定位该提供方的“设置密钥” | 本机密钥只在本机管理。只传稳定标识，不传凭据。返回后按原会话刷新 |
| 模型已移除或不可见 | “切换模型”，保留原引用并标注不可用 | 不隐式重选，不把缺目录当成没有配置 |
| 本机连接中、断连或版本不兼容 | 分别显示等待、重连或更新指引 | 缓存行标注过期，不把本机请求静默改发工作区宿主 |
| 配置保存成功，列举模型失败 | “已保存，目录获取失败”，保留手填和重试 | 目录成功只证明列出了模型。仅在真实请求成功后说明请求可用，不自动发起计费测试 |

[配置向导](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/settings-panel.ts#L1595)允许目录失败后手填，完成后仍统一报告 connected。
[保存函数](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/settings-panel.ts#L1348)会连同默认模型一起更新。
建议完成前明示“设为该层默认模型”，已有默认值时保留原选择，另提供“仅在本聊天使用”。
取消不得改默认值，配置完成后回到原输入位置，不代发消息。

还要核对以下三处接口。

1. [本机行](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/settings.ts#L2397)点击只发 `openLocalModels`，经[命令桥](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/settings-panel.ts#L1245)新开面板，[本机界面](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode-local/src/webview/model-settings.ts#L388)可能默认选择第一条。
   传入提供方 ID，复用面板前检查未保存内容，切换后丢弃旧探测回包。
   在 A、B 并存时点 B 只编辑 B，B 已移除则给出明确提示。
2. [路由候选](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/packages/harness/src/services/model.ts#L296)包含本机模型，[保存校验](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/settings-panel.ts#L938)却只拿冒号前片段和裸 ID 比较。
   复用 `parseModelRef`，让空值、`auto`、裸 ID、`remote/…`、`local/…` 与含斜杠的模型名都能往返。
   离线旧项可见且不会被无关编辑清除。
3. [聊天推理菜单](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/webview/chat.ts#L771)在空档位时回填六档，[设置面板](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/settings-panel.ts#L1975)给出固定选项。
   两处共用模型能力描述，区分未知、明确不支持与可关闭。
   持久化偏好超出模型能力时展示“偏好 → 实际值”，保留已有上下文窗口超限提示。

## 三、两套界面一起改的规则

### 当前会话和新聊天默认值

[聊天选择](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/chat-panel.ts#L3120)写入 Session，而 [`/permissions` 和 `/model`](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/slash.ts#L231)、[`/status`](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/slash.ts#L402)存在读取无会话配置或调用默认层选择器的路径。
[命令包装](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/register.ts#L9)也没有返回异步处理结果，回显可能早于选择完成。
[命令面板的模式与网络开关](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/ui/status.ts#L33)走[文件层策略更新](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/packages/harness/src/services/settings.ts#L1329)，也需要向用户说明写入范围。

建议聊天按钮、设置摘要、状态命令和审批卡读取同一个会话的有效配置。
`/model` 若保留修改默认值的行为，应在选择前明示范围，并提供修改当前聊天的独立选择。
从聊天进入 Settings 要带目标页、字段、会话和作用域，而从设置返回时保持原草稿与阅读锚点。
运行中变更只提示何时生效，不把下一轮策略误写成当前工具已获授权。

建议按下表固定入口与返回位置。

| 操作起点 | 目标位置 | 返回后的可见结果 |
| --- | --- | --- |
| 模型菜单“管理默认值” | Models 的 User 或可信 Workspace 层 | 保留当前会话显式覆盖，说明新默认值影响哪些聊天 |
| 本聊天模式、审批或沙箱的“查看原因” | Session → Policies 对应段 | 同一聊天中的策略摘要刷新，已有回合仍按开始时的策略运行 |
| 上下文用量卡的“调整压缩” | Session → Agent → Conversation | 显示窗口预算与下一轮生效时间，原有消息保持可读 |
| 回合过程的“调整显示” | UI → Conversation，明确是共享设置 | 预览折叠效果，保存后回到同一回合 |
| 缺少本机密钥 | Comonad Local 指定服务商的 Authentication | 刷新本机目录，恢复先前草稿，未连接时继续保留修复入口 |

### 视觉层次与键盘

| 维度 | 现状与调整 |
| --- | --- |
| 主次 | 聊天的高饱和用户气泡、发送、Review 同时突出。降低已发气泡的视觉权重，正在等待的决定优先，普通信息用安静的次级样式。设置的选中层用选中态与字重，成功和风险另配文字 |
| 密度 | 保留 VS Code 字体、主题色、紧凑控件和当前设置分组。正文以宿主字号为基准，说明不低于可读的次级字号。建议统一 4/8/12/16 px 间距及至少 24 px 的常用图标点击区，允许缩放换行 |
| 键盘与辅助技术 | 回放的可访问性树有名为 Message Comonad 的外层文本框和无名内层文本框。把可访问名称放到实际编辑面，关联候选与活动项。模型及策略触发器读出当前值，重要状态用简短播报，避免逐 token 播报 |
| 菜单与弹窗 | 保留已有方向键和 Esc 行为。MCP 行需支持 Enter/空格，Prompts 与消息详情弹窗需限制焦点并在关闭后归还，主菜单、子菜单、提示浮层不能互相遮挡 |
| 文案与主题 | 优先提取配置、审批、失败和恢复文案，保留命令及模型 ID 原文，允许中英文搜索别名。验证亮、暗、高对比、减少动效、长路径和中文输入法。草图用中文示意，不改变产品默认语言 |

实现时优先提取现有 Webview 内的弹层定位、状态展示、作用域判断与草稿逻辑。
跨宿主传递类型化状态、操作 ID 和不含凭据的资源标识。
先修一个纵向流程再复用，避免把全量框架迁移设成前置条件。

## 四、实施顺序与验收

### 建议拆成六个可独立回退的交付批次

| 批次 | 优先级和依赖 | 主要落点 | 退出条件 |
| --- | --- | --- | --- |
| 0　固定复现 | 先开工 | 在 `apps/vscode` 增加可控时序的 Webview 回放，用仓库已有模板、模拟消息和临时配置。给 Local 同样的测试入口 | 能稳定复现 C1、C2、S2、S3、S4，记录变更前结果。区分已知失败与新增回归 |
| 1A　聊天内容 | P0，依赖 0 | `webview/chat.ts`、`composer.ts`、`shared/chat-protocol.ts`、`ui/chat-panel.ts` | 先修末帧，再修查询与会话绑定。双视图、切会话、拒发、停止、恢复均通过 |
| 1B　设置数据 | P0，与 1A 并行 | `settings-protocol.ts`、`settings-panel.ts`、`webview/settings.ts`、本机模型面板及其协议 | 先落实 S1 身份和分层读写，再修 S2、S3。逐层回读差异只含确认过的项，错误和乱序不吞草稿 |
| 2　可达性 | P1，布局试验可与 1 并行 | `chat.css`、`settings.css`、菜单、导航、焦点控制与组合框 | C3、S4 通过。关键操作无遮挡，失焦和搜索取消可恢复，所有作用域往返可用 |
| 3　模型和决策 | P1，依赖 1A、1B | 模型状态、配置向导、Local 命令桥、`slash.ts`、`participant.ts`、审批与恢复 | C4、S5 通过。配置失败能原地修复，任何入口均能解释本聊天模型、策略及实际授权 |
| 4　阅读与一致性 | P2，依赖 2、3 | 回合、工具卡、变更摘要、九页文案与共享样式 | C5 和九页分项目标通过。明暗、高对比、中文长文本和键盘回归完成，中英文指南与界面一致 |

第一批建议从“末段完整显示”和“MCP 只改超时”两条最小用例开始。
两者都能由固定输入直接判断结果，适合先建立回归保护。
若排期紧，先收敛 1A 和 1B，布局及文案可以按独立变更逐步合入。

### 验证清单

| 测试层 | 必测组合 | 通过标准 |
| --- | --- | --- |
| 消息与数据 | 固定和乱序回包、A/B 聊天、无会话首次发送、侧栏与编辑器并存、两层文件同名配置、失败与重试 | 目标错配、未确认字段差异、过期回执覆盖、完成后漏字均为 0 |
| 真实浏览器布局 | 聊天 280/320/360/420/560/800 宽，重点 320 × 520。设置 360/500/640/720/960/1280 宽及手动拖宽导航。本机页 460/800 宽 | 除局部代码和表格外无横向溢出。对按钮做祖先裁切和命中检查，菜单不越界。错误可读且可定位 |
| VS Code 开发宿主 | 明暗、高对比、100%/125%/150% 缩放，受信任与未信任、无目录、本机扩展缺失、离线及重连 | 验证真实主题、原生标题栏、快捷键、焦点、文件审查和密钥提示。测试使用临时配置、假端点和模拟凭据 |
| 键盘与读屏 | 只用键盘完成添加、选模型、引用、审批、改层、取消、查找和恢复。至少用一种读屏器核对状态提示 | 焦点可见、顺序可预测，Esc 返回发起点。组合框可听到名称、当前值和选中项。错误信息不依赖颜色或悬停 |
| 长对话与性能 | 多轮分页、长代码、流式输出、手动上滚、展开工具、附加长文本 | 阅读锚点不跳，输入不因全量回放阻塞。建议同机记录变更前后 P95 输入到绘制耗时与长任务数，结果不得显著退化 |

[已有编辑器测试](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/test/extension.test.ts#L1136)覆盖部分模板、样式和模型状态，[输入测试](https://github.com/zeroDtree/comonad/blob/3d61bce0a09c51932e87e1a2a197f8b11d861935/apps/vscode/src/test/composer.test.ts#L52)覆盖引用、撤销和中英文偏移。
新增浏览器行为断言与宿主往返测试，保留现有约束。
功能实施时按 [贡献指南](../../../CONTRIBUTING.md) 执行相关包测试、`pnpm check-types`、`pnpm lint`、`pnpm test` 和 `pnpm --filter comonad test:pair`。
本次评审未执行整套发布检查。

### 用户验证与回退

建议让首次使用者与已有多模型配置的用户分别完成三项任务。
一是配置指定主机并发起首轮，二是在上滚阅读时发现并拒绝审批，三是只改当前会话模型并解释新聊天将用哪个模型。
对比改前改后的完成率、耗时、走错入口次数、是否能正确说出作用域。
先记录基线，任何误发、误写或误授权都应先定位，不能用平均完成时间抵消。

每批分开合入，布局回退不得撤销内容完整性和写入保护。
若遇旧协议或无法确认目标，保留草稿并提示刷新，无条件回落到活动会话或默认文件会重新引入风险。
不迁移已有用户文件，不改变默认授权范围。
实施时同步 [聊天](../../guide/chat.md)、[模型](../../guide/models.md)、[安全](../../guide/safety.md)、[设置](../../reference/settings.md)及 `docs/zh/` 对应页，重点核对模型菜单入口、Session 只读页、规则作用域和保存反馈。
