# Comonad Harness 迁移计划

> 本文保留迁移时的设计与基线。新开发请从[当前架构](docs/zh/architecture/overview.md)和[构建步骤](docs/zh/development.md)开始。
> 基线源码链接指向迁移前仓库的固定提交，相关记录见[工程索引](docs/internal/index.md)。

**状态**　M0–M6 已在本地实施。可独立运行的 Harness、VS Code 双扩展、CLI、SSH 模型桥与 ACP 适配器已交付。下文保留实施顺序和验收标准，逐项结果、验证范围、已知限制与发布交接见[迁移验收报告](docs/internal/migration-report.md)。未推送、打标签或发布。

**本次布局决策**　仓库顶层分为应用 `apps/`、共享库 `packages/` 和可独立安装的插件 `plugins/`。公式渲染与 PDF 解析分别迁到 `plugins/math/`、`plugins/pdf/`。源码目录使用短名，包名、插件 ID、VSIX 内路径和用户安装路径保持兼容。

## 1. 目标与约束

- VS Code 与 CLI 共用同一个 Agent Loop、工具策略、审批和变更记录实现。每个宿主独立创建运行实例，首版不共享会话目录。
- VS Code 继续在扩展宿主进程内运行 Harness。先用 CLI 验证公共接口，再根据 ACP 互操作结果评估跨进程客户端。
- Runtime 与 Execution 同机。文件工具、Shell、沙箱、Change Journal、scratch 和 broker 共用本机文件系统。保留本地执行路径，暂不引入执行 RPC。
- 保持模型调用的流式回调与最终结果、重试、用量统计和防重复计费语义。区分模型连接协议、客户端协议及 Webview 消息。
- 继承原仓库 Git 主线，保留 CHANGELOG、许可证与第三方声明。`ref-pkgs/` 仅作本地只读参考，构建、测试、清理和格式化都不得依赖或写入该目录。
- 首轮只在本地工作，不推送、不打标签、不发布。暂缓 Desktop、Web、WebSocket Relay、插件市场、远程执行、全仓格式化和大规模服务拆分。

## 2. 目标结构

```text
comonad/
├── apps/
│   ├── vscode/                   # 原 packages/comonad
│   │   ├── src/
│   │   │   ├── main.ts
│   │   │   ├── app.ts
│   │   │   ├── host/             # VS Code Host、命令桥接与窗口事件
│   │   │   ├── plugins/          # 宿主内置行
│   │   │   ├── tools/            # 编辑器工具
│   │   │   ├── ui/
│   │   │   ├── webview/
│   │   │   └── shared/           # 扩展与 Webview 共用的展示代码
│   │   ├── resources/
│   │   └── packages/             # 打包时生成，Git 忽略
│   ├── vscode-local/             # 原 packages/comonad-local
│   └── cli/                      # @comonad/cli，命令 comonad
│       └── src/                  # main.ts、commands/、host/、output/、ssh/、acp/
├── packages/
│   ├── harness/
│   │   ├── src/
│   │   │   ├── index.ts
│   │   │   ├── host.ts
│   │   │   ├── browser.ts
│   │   │   ├── plugin-api.ts
│   │   │   ├── testing.ts
│   │   │   ├── create-harness.ts
│   │   │   ├── events.ts
│   │   │   ├── contracts/        # 宿主、模型桥接、执行及插件契约
│   │   │   ├── services/
│   │   │   ├── lib/
│   │   │   ├── tools/
│   │   │   └── compat/           # DSH 兼容层
│   │   └── tests/                # 单元、集成、契约测试及夹具
│   ├── protocol/                 # @comonad/protocol，内部模型 RPC
│   ├── model-host/               # @comonad/model-host
│   └── comonad-model/            # @comonad/model
├── plugins/                      # 独立插件源码，每个子目录一个 workspace 包
│   ├── math/                     # comonad-plugin-math
│   │   ├── package.json
│   │   ├── src/
│   │   └── resources/            # math.css 等源资源
│   └── pdf/                      # comonad-plugin-pdf
│       ├── package.json
│       └── src/
├── docs/                         # architecture/、guide/、reference/、internal/、zh/
├── packaging/comonad-extension-pack/
├── scripts/
├── ref-pkgs/                     # 本机参考，Git 忽略
├── pnpm-workspace.yaml
├── pnpm-lock.yaml
└── tsconfig.base.json
```

根 `pnpm-workspace.yaml` 的包匹配范围如下。保留现有 `allowBuilds` 等设置，文档站继续使用自己的 npm 锁文件。

```yaml
packages:
  - "apps/*"
  - "packages/*"
  - "plugins/*"
```

### 2.1 插件源码、分发与安装

| 迁移前 | 迁移后 | `package.json#name` 与插件 ID | 宿主能力及默认行为 |
|---|---|---|---|
| `packages/comonad-plugin-math/` | `plugins/math/` | `comonad-plugin-math` | 依赖 `chatWebview`，VS Code 首次默认安装，尊重禁用及卸载决定 |
| `packages/comonad-plugin-pdf/` | `plugins/pdf/` | `comonad-plugin-pdf` | 依赖 `references`，默认不安装，由用户选择启用 |

仅将独立分发、声明 `comonad.plugin: true` 的包放入顶层 `plugins/`。`reactions`、`localCatalog` 等内置行随宿主，DSH 兼容行随 Harness。`tools/math.ts` 是计算工具，保留在内核，与 KaTeX 渲染插件分开。

**路径约定**　以公式插件为例，PDF 使用相同规则。

```text
plugins/math/                                  源码，按 manifest.name 确定 ID
  → apps/vscode/packages/comonad-plugin-math/   扩展构建暂存目录
  → extension/packages/comonad-plugin-math/     VSIX 中的目录
  → ~/.comonad/plugins/comonad-plugin-math/     用户安装目录
```

- 构建端只扫描 `plugins/*/package.json`，按声明发现插件。缺失名称、ID 重复、声明损坏或必需资源缺失均使构建失败。新增合规插件不需要改写构建脚本中的名称列表。
- 保留 `cordis.yml` 中的 `./plugins/<id>/dist/index.js`、`~/.comonad/plugins/.defaults.json` 和第三方插件记录。
- 现有[安装界面](https://github.com/zeroDtree/comonad-vscode-extension/blob/40cde0d6deaf7e2ea71e359f822395dea998da3c/packages/comonad/src/ui/settings-panel.ts#L257)和[插件服务](https://github.com/zeroDtree/comonad-vscode-extension/blob/40cde0d6deaf7e2ea71e359f822395dea998da3c/packages/comonad/src/services/plugins.ts#L509)都可能按目录名生成 ID。开发时从以原 ID 命名的暂存目录安装，发行版从扩展内对应目录安装，均显式传入原 ID。用户手动选中这两个源码目录时提示选择构建产物，避免生成 `math`、`pdf` 重复项或复制开发依赖。第三方插件保留原有安装规则。
- 宿主按能力装载插件。CLI 缺少 `chatWebview` 时跳过公式插件，PDF 仅在提供 `references` 且用户明确启用时加载。保留已知内置行 ID，缺少宿主能力时标明原因，避免将旧 UI 行解释成外部包名。
- 每个插件单独打包。`cordis`、`schemastery`、`vscode` 由宿主按能力提供并在插件构建中标为 external。验证同一宿主内服务和插件共享 Cordis 实例。

### 2.2 依赖与公共接口

```mermaid
flowchart TB
  VS["apps/vscode"] --> H["packages/harness"]
  CLI["apps/cli"] --> H
  CLI --> ACP["acp/ · M5"]
  ACP --> H
  Math["plugins/math"] -. "plugin-api" .-> H
  PDF["plugins/pdf"] -. "plugin-api" .-> H
  H --> Exec["LocalExecutionHost"]
  H --> Router["模型路由"]
  Router --> Runtime["运行端模型服务"]
  Router --> Client["ModelBridgeClient"]
  Client --> Transport["HostTransport"]
  Transport --> Bridge["VS Code 命令桥"]
  Bridge --> Local["apps/vscode-local"]
  Transport --> SSH["SSH 反向隧道 · M4b"]
  SSH --> Serve["comonad model serve"]
  Local --> MH["packages/model-host"]
  Serve --> MH
  MH --> Model["packages/comonad-model"]
  Runtime --> Model
```

实线表示调用关系，虚线表示插件依赖的公共类型。应用负责组装，Harness 只依赖宿主契约。`packages/*` 与 `plugins/*` 禁止反向导入 `apps/*`。跨包用 `workspace:*` 声明依赖，使用显式 `exports` 取代指向兄弟包源码的 `paths` 和跨包相对路径。

| 入口或目录 | 职责 |
|---|---|
| `@comonad/harness` | `createHarness`、生命周期、会话与回合操作，保留 VS Code 所需的进程内适配接口 |
| `@comonad/harness/host` | 宿主组装所需的配置、文件访问策略、沙箱能力及编辑器适配接口 |
| `@comonad/harness/browser` | 仅显式导出 `line-diff`、`reference-format` 等纯函数，无 Node、Cordis 或 VS Code 依赖 |
| `@comonad/harness/plugin-api` | 只公开插件需要的契约，如 `ReferenceResolver`、`DocumentAttachment`、可选的 `ChatAssetSpec`。聊天资源服务实现留在 VS Code |
| `@comonad/harness/testing` | 假 Host、假模型与测试辅助函数，仅供测试使用 |
| `apps/vscode/src/shared/` | `chat`、`settings`、`review`、`file-review` 四类 Webview 消息及审查视图模型 |
| `packages/protocol/` | 模型 RPC 的消息、能力及版本。ACP 适配放在 CLI，Webview 消息留在应用 |

## 3. 基线与已知风险

参考扩展 `main` 固定为 `40cde0d6deaf7e2ea71e359f822395dea998da3c`。下表列出迁移前的审查结果，完整基线由 M0 建立。文中源码链接指向本地只读快照。导入历史后，没有参考目录的检出可用 `git show 40cde0d:<仓库内路径>` 查看原文件。

| 现状与证据 | 迁移要求 |
|---|---|
| [测试夹具](https://github.com/zeroDtree/comonad-vscode-extension/blob/40cde0d6deaf7e2ea71e359f822395dea998da3c/packages/comonad/src/test/harness.ts#L27) 手工挂载服务，仍经 checkpoints、local-model-client 引入 VS Code | M2a 用普通 Node 启动真实服务树 |
| [测试构建入口](https://github.com/zeroDtree/comonad-vscode-extension/blob/40cde0d6deaf7e2ea71e359f822395dea998da3c/packages/comonad/esbuild.js#L299) 漏列 `plan-rules.test.ts` 与 `provider-layers.test.ts` 共 12 项。此前用 Node 单独运行 6 份文件，95 项通过 | M0 先记录原状，再补齐发现机制。95 项仅为抽样 |
| [双扩展握手测试](https://github.com/zeroDtree/comonad-vscode-extension/blob/40cde0d6deaf7e2ea71e359f822395dea998da3c/packages/comonad/src/test/local-extension.test.ts#L7) 在本机扩展缺席时直接返回 | M0 将双扩展测试独立列入 CI 并强制检查两端 |
| [会话存储](https://github.com/zeroDtree/comonad-vscode-extension/blob/40cde0d6deaf7e2ea71e359f822395dea998da3c/packages/comonad/src/services/sessions.ts#L1245) 初次访问会清理并修改历史记录，[恢复流程](https://github.com/zeroDtree/comonad-vscode-extension/blob/40cde0d6deaf7e2ea71e359f822395dea998da3c/packages/comonad/src/services/runs.ts#L1488) 还会重排任务、重放结算和唤醒通知 | M2c 区分只读访问与持有所有权的恢复 |
| [工具策略](https://github.com/zeroDtree/comonad-vscode-extension/blob/40cde0d6deaf7e2ea71e359f822395dea998da3c/packages/comonad/src/lib/policy.ts#L572) 可直接允许写入，`approvalResponse: never` 只拒绝已经进入审批的请求 | M3 在能力层限制非交互权限 |
| [模型配置](https://github.com/zeroDtree/comonad-vscode-extension/blob/40cde0d6deaf7e2ea71e359f822395dea998da3c/packages/comonad-model/src/config/resolve.ts#L35) 默认优先已存密钥，[MCP](https://github.com/zeroDtree/comonad-vscode-extension/blob/40cde0d6deaf7e2ea71e359f822395dea998da3c/packages/comonad/src/services/mcp.ts#L47) 和 [Hooks](https://github.com/zeroDtree/comonad-vscode-extension/blob/40cde0d6deaf7e2ea71e359f822395dea998da3c/packages/comonad/src/services/hooks.ts#L359) 子进程可继承环境变量 | M3 明确凭据来源并验证子进程隔离、输出脱敏 |

## 4. 首轮实施与验收

按 **M0 → M1 → M2a → M2b → M2c → M3** 推进。每个阶段保留可回退的本地提交。行为变更、纯移动、引用修复分开审查，移动和必要的引用修复在同一阶段交付。

阶段结束时从干净检出验证安装、类型检查、lint、产物检查和全部适用测试。按包核对发现、通过、失败和跳过的用例，测试总数不得无故减少。关键场景缺失或新增失败时先修复再推进。

### M0　导入历史并建立可信基线

1. 保全目标仓库尚未跟踪的 `plan.md` 和 `.gitignore`，检查目标分支、远端和工作区。固定源提交，从本地参考仓库以 `--no-tags` 获取 `main`，核对 SHA 后建立目标主线，合并忽略规则并恢复计划。若目标已有新提交，保留双方历史，禁止强制覆盖。
2. 原主线共 20 个提交，33 个标签中仅 5 个可从 `main` 到达。另行归档全部引用并验证可恢复。新主线不推旧标签。M0 后旧仓仅处理紧急修复，逐项同步至新主线。
3. 导入后先将 [publish.yml](https://github.com/zeroDtree/comonad-vscode-extension/blob/40cde0d6deaf7e2ea71e359f822395dea998da3c/.github/workflows/publish.yml) 和文档部署改为手动构建，禁用 Marketplace、GitHub Release 和 Pages 的写入步骤，移除不需要的写权限。保留普通 CI。限制 [clean-vsix.mjs](https://github.com/zeroDtree/comonad-vscode-extension/blob/40cde0d6deaf7e2ea71e359f822395dea998da3c/scripts/clean-vsix.mjs#L8) 只清理指定制品目录。
4. 在独立检出和临时用户目录中执行下列检查。沿用 CI 的 Node 24、pnpm 11.9.0 和文档站 Node 22。无显示环境的 Linux 用 `xvfb-run -a` 运行 VS Code 测试。

```sh
pnpm install --frozen-lockfile
pnpm check-types
pnpm lint
pnpm check-artifacts
node scripts/sync-vsix-version.mjs --check
pnpm test
pnpm --filter comonad test:pair
pnpm package
bash scripts/reinstall.sh --build-only
pnpm package:extension-pack
(cd docs && npm ci && npm run build)
```

5. 记录原始结果，再补入遗漏测试。按包自动发现测试或在 CI 比对测试文件与实际入口，防止漏跑、重复运行和旧编译产物干扰。双扩展模式必须验证两个扩展存在、激活成功，并完成 hello、ping、close。
6. `pnpm package` 只做生产构建。用后续两条打包命令生成主扩展、本机扩展、Extension Pack 三个 VSIX。归档版本、校验和、解压清单、命令、配置及插件资源，使用隔离的 VS Code 配置验证安装和激活。检查扩展包引用的两个 ID。

**通过条件**　记录原始及补齐覆盖后的基线，已知失败单列并定位。可复现的基线提交、三个制品及测试报告可用于 M1 对比和回退。未调用发布脚本，参考目录无变更。

### M1　迁移应用和插件目录

- 按第 2 节移动两个应用和两个插件。保持 `zeroDtree.comonad`、`zeroDtree.comonad-local`、`zeroDtree.comonad-extension-pack` 以及两个插件原包名。更新工作区匹配规则，重新生成锁文件的 importers 和链接，复核无意外依赖升级。
- 调整两个应用的 `tsconfig`、类型检查与 lint 脚本、Webview 配置、`vscode-test.pair.mjs`、调试任务、CI、打包、版本同步和清理脚本。更新 README 两份副本、CONTRIBUTING 和中英文开发文档。保留用户配置示例中的运行时路径。
- 修改 [esbuild.js](https://github.com/zeroDtree/comonad-vscode-extension/blob/40cde0d6deaf7e2ea71e359f822395dea998da3c/packages/comonad/esbuild.js#L18) 的插件发现路径，保持 `syncBundledPlugins` 输出到 `apps/vscode/packages/<id>/`。验证开发、watch、测试和生产构建都能找到插件。保留模型边界测试读取的 `packages/comonad-model` 源及其暂存逻辑，直到 M2b 迁出测试。
- 同步 `.gitignore`、`eslint.config.mjs`、`scripts/check-source-artifacts.mjs` 对三个工作区根目录的覆盖。忽略生成的插件包、`math.js`、KaTeX 样式与字体，继续跟踪 `plugins/math/resources/math.css` 等源资源。
- 区分测试访问的对象。读[源码清单](https://github.com/zeroDtree/comonad-vscode-extension/blob/40cde0d6deaf7e2ea71e359f822395dea998da3c/packages/comonad/src/test/extension.test.ts#L11831)的用例改到 `plugins/`，读[扩展内插件](https://github.com/zeroDtree/comonad-vscode-extension/blob/40cde0d6deaf7e2ea71e359f822395dea998da3c/packages/comonad/src/test/extension.test.ts#L12112)的用例保留原路径。禁止全仓替换 `packages/`。

**通过条件**　从不含 `ref-pkgs/` 与旧产物的干净检出完成构建，三份 VSIX 文件清单和公开配置与 M0 一致。额外验证以下场景。

| 场景 | 预期结果 |
|---|---|
| 首次安装 | 识别两个原 ID。公式可渲染，JS、CSS、字体齐全。PDF 默认关闭，启用后可提取示例文档文本 |
| 旧版本升级与重启 | 旧 `cordis.yml` 可直接加载，保留禁用和卸载决定，第三方插件文件不被覆盖 |
| 手动安装、卸载、重新安装 | 每个插件只出现一次，原 ID 可重复使用，无 `math` 或 `pdf` 短名副本 |
| 插件清单异常 | 重复 ID、损坏清单或缺少关键资源使构建失败并报告具体路径 |

### M2a　原地解耦并统一启动流程

- 从 `app.ts` 提取 `createHarness`，统一注册、初始化、启动和销毁。生产客户端与集成测试复用同一服务树，测试仅替换 Host、模型和存储等外部依赖。
- `checkpoints.ts` 保留变更记录，三个审查界面与 `setContext` 由 VS Code 注册。保留 `checkpoints` 行对两者的联合开关。
- 提取 `ModelBridgeClient` 与最小 `HostTransport`。VS Code 实现命令桥、扩展发现和窗口事件。无桥接宿主可以直接使用运行端模型，显式选择不可用的 `local/...` 时给出错误。保留租约、分块、取消和重连行为。
- 将 `extensionUri` 改为宿主注入的资源路径和模块绑定。拆分内核行与宿主行，保持 `cordis.yml` 的 ID 和开关行为。首次 Catalog、MCP 配置加载由内核协调并等待就绪，文件监听、窗口反应和 `localCatalog` 留在 VS Code。
- `git_diff` 移入内核，`find_files` 提供 Node 实现。符号、诊断、编辑器编辑与 VS Code 任务留在适配层。回归测试旧 `tools-vscode` 禁用配置和工作区访问限制。

**通过条件**　在没有 `vscode` 模块、没有模拟 VS Code API 的 Node 进程中启动真实服务树，首轮能发现测试工具和已配置的假 MCP 服务。用假模型完成回合、取消、销毁，进程自行退出。原 VS Code 单扩展与双扩展测试继续通过。

### M2b　抽取 Harness 并落实包边界

- 先移动已解耦文件，再单独修复入口与引用。沿用 `services/`、`lib/`、`tools/`，不同时重写 Agent、会话和编排服务。
- 按第 2.2 节建立导出。移除将 `@comonad/*` 指向扩展 `src/*` 的通配别名。Math 和 PDF 只引用公开契约，不打入第二份 Harness 或 Cordis。
- 将通用插件构建逻辑从 VS Code 的 `esbuild.js` 提取到 `scripts/`，各插件声明自己的构建、类型检查、lint 和测试脚本。宿主只负责选择和复制已构建的插件。验证在不构建 VS Code 的情况下，`pnpm --filter comonad-plugin-pdf... build` 能独立构建 PDF 及依赖，公式插件同理。
- 内核和模型纯逻辑测试随包在 Node 中运行，涉及 VS Code 的激活、UI、命令桥与安装测试留在应用。拆开混合测试，模型边界测试直接读取本包，再移除测试专用暂存，记录相应制品差异。
- CI 检查源码、类型声明和实际打包依赖图。禁止 Harness 引入 `vscode` 或 `apps/*`，禁止 Webview 经共享入口引入 Node 内置模块。对 DSH 工具注册、`tools/*` 事件和 schemastery 增加契约测试。

**通过条件**　独立构建和消费 Harness、两个插件和浏览器入口。宿主能加载两个插件，旧行开关有效，插件使用宿主提供的 Cordis 服务。无新增跨包源码引用，迁移前后关键测试均有归属。

### M2c　会话一致性与数据回退

1. 先用独立进程、临时存储和两个工作区复现竞争。用旧版会话、子任务、附件、日志和检查点建立固定夹具。
2. 将新建和按 ID 打开分开。`runTurn`、`stop`、`resume`、`fork`、预览与上下文报告均显式传入 `sessionId`。复用 `sessions.require(id)`，失效 ID 明确失败。活动选择和未提交草稿按客户端隔离。
3. 提供无副作用的只读入口。`session list` 不启动完整服务树，不执行恢复、清理、重命名、插件安装或写盘。配置查询和模型列表也不得唤醒已有任务。
4. 以根会话及其子会话为单写者范围。写入前原子取得所有权并续租，覆盖保存、延迟 flush、删除、变更记录和任务结算。接管时更新所有权代次，提交时在互斥区内核验代次，拒绝旧进程回写。全库清理及附件回收单独协调，无法确认安全时延后。
5. 恢复前验证工作区、信任状态和所有权。CLI 仅恢复显式选择的会话。VS Code 启动恢复限定到当前工作区已取得所有权的会话。重复恢复不得重复结算、重发通知或重复执行任务。
6. 持久化格式如需变更，加入版本号、逐版本迁移和迁移前备份。只读查询不触发升级，遇到未知新版本拒绝写入。用夹具演练升级中断、重试和旧版本恢复。

**通过条件**　两个进程并发争用时只有一个写者。崩溃后可接管，旧写者的延时保存被拒绝。进程 A 留有排队任务和未读通知时，进程 B 通过只读接口列出会话，会话与附件内容不变，工具和模型调用均为零。无效 ID 不会影响其他会话。M3 再通过 CLI 的 `session list` 重跑该场景。

### M3　最小可用 CLI 与安全边界

- **命令**　提供 `comonad run`、`chat`、`session list|resume`、`model list` 和 `config`。支持流式文本、工具状态、终端审批、`ask_user` 与 Ctrl+C 取消。关闭时完成必要的持久化、释放所有权并回收子进程。
- **存储**　Node Host 沿用 `~/.comonad/settings.json` 和受信项目的 `.comonad/`，遵循 `COMONAD_HOME`。CLI 的会话、附件、检查点、审计与临时文件放入独立的 `~/.comonad/state/`。VS Code 继续使用原扩展存储。CLI 的插件生成文件和可写副本独立存放，启动时不改写 VS Code 的插件目录、模块代理、`cordis.yml` 与默认安装记录。
- **信任与授权**　首次遇到工作区默认不信任。信任决定由宿主维护，项目不能自行授权。未信任时不读取项目配置，不启用项目 Hooks、MCP 或插件。非交互默认仅授予必要的只读能力，写入与命令执行须通过参数显式授权。最终权限取宿主、命令行上限、工作区信任、会话及工具策略的交集。旧会话、允许规则、子任务均不能扩大上限。无人应答的审批拒绝，提问不得阻塞。
- **凭据**　复用模型包的 `KeyProvider` 和 `keySource` 解析。显式偏好优先，未配置时 CLI 优先环境变量，再回退用户凭据文件，VS Code 保持原行为。POSIX 文件权限 `0600`，其他平台验证等效访问控制，无法保证时不落盘。CLI 不读取 VS Code SecretStorage，项目目录不保存密钥。
- **输出**　`run --json` 的 stdout 只写带版本号的 JSON Lines。事件包含 `sessionId`、`turnId` 和类型，每轮恰有一个终止事件。明确成功、拒绝、取消和执行失败对应的状态与退出码。诊断写 stderr，内部 Cordis 事件经过映射后再对外输出。
- **隔离与脱敏**　MCP、Hooks 和 Shell 的子进程只继承必要环境及明确授权的变量。用测试凭据验证子进程环境、错误信息、审计、Decision Trace、调试日志和 JSON 输出均不泄露凭据。对受信任的进程内插件明确说明其访问范围。

**首轮通过条件**　从构建产物在仓库外启动 CLI，确认无开发目录或未分发的私有包依赖。CI 用假模型覆盖读取、审批后写入、拒绝、取消、重启恢复和 JSON 解析。额外测试宽松配置、无终端、失效 ID、未信任项目及插件隔离。用隔离配置完成一次真实模型验证并记录结果。VS Code 双扩展、插件和三份 VSIX 回归通过后再进入下一轮。

## 5. 后续阶段

M4a 和 M5 都依赖 M3，可独立开展。M4b 依赖 M4a。客户端协议验证无需等待 SSH。

### M4a　模型路由、传输与本机执行

- 沿用 M2a 的 `HostTransport`，引入内部 `hostId`，保留 `local/...`、`remote/...`、无前缀和 `auto` 的选择语义。模型 RPC 维持 `PROTOCOL_VERSION = 3`，通过能力协商处理可选功能。
- 当前[运行端](https://github.com/zeroDtree/comonad-vscode-extension/blob/40cde0d6deaf7e2ea71e359f822395dea998da3c/packages/comonad/src/services/model.ts#L237)直接创建 `ModelRuntime`，[本机扩展](https://github.com/zeroDtree/comonad-vscode-extension/blob/40cde0d6deaf7e2ea71e359f822395dea998da3c/packages/comonad-local/src/model/local-host.ts#L49)使用 `ModelHost`。先对齐路由、取消、重试、用量及静默补全的契约测试，再将重复逻辑收敛到共享实现。
- 为文件和 Shell 提供窄的 `ExecutionHost` 与本机实现。授权、路径检查、沙箱、变更记录仍在强制执行路径上。
- 断连后限时等待，再暂停并允许恢复。只有明确配置时才使用备用模型。请求超时或执行结果未知时禁止自动重发。

**通过条件**　用 M0 制品作为旧版，分别测试仅升级主扩展、仅升级本机扩展、同时升级两端。三种组合都要通过握手、分块、流式、取消、重连及超时测试。模拟丢失响应时不产生重复模型请求。

### M4b　SSH 反向隧道

`comonad model serve` 使用本机凭据和共享模型服务。提取现有 RPC 服务端的连接、缓冲、流与取消处理，供命令桥和 SSH 复用。隧道两端只监听回环地址，使用短期一次性令牌认证，将连接与可访问的流绑定。令牌不进入参数、日志或持久化配置。

**通过条件**　覆盖认证失败、凭据过期、令牌重放、跨连接操作、断连清理及额度保护。真实 Remote-SSH 环境验证一次，确认远端不接收提供商密钥。

### M5　ACP 客户端接入

`comonad acp` 在 `apps/cli/src/acp/` 中实现。锁定经验证的稳定协议和 SDK 版本，按 [ACP 初始化规范](https://agentclientprotocol.com/protocol/v1/initialization) 协商能力。通过 [stdio](https://agentclientprotocol.com/protocol/v1/transports) 提供会话、流式、审批与取消，stdout 专用于 JSON-RPC，与 `run --json` 分开。

先核对目标版本对 Fork、任务图和 Keep/Undo 的原生支持。仅对缺口使用[带命名空间的扩展方法](https://agentclientprotocol.com/protocol/v1/extensibility)，以 `_` 开头并通过 `_meta` 声明能力。

**通过条件**　用标准客户端跑通会话创建、恢复、流式、审批与取消。客户端不支持扩展时基本会话仍可用。根据结果决定 VS Code 是否另行迁出进程。

### M6　文档、交付与发布切换

- 维护 `docs/architecture/` 下的 `overview.md`、`harness.md`、`hosts-and-transport.md`、`security.md`、`migration.md`。开发文档区分源码路径、成品路径和用户安装目录，更新 roadmap 的 CLI 与多客户端范围。
- DSH 兼容范围为工具注册、`tools/*` 事件和 schemastery，不承诺兼容其 agent/session 内部接口。保留现有许可证和第三方声明，不复制其他参考项目代码，不调整包许可。
- 按第 6 节交付证据。仓库所有者另行切换 Marketplace OIDC 信任、文档站地址、仓库链接和旧仓归档说明。实际推送、打标签、恢复自动发布与归档不在本计划的本地执行范围。

## 6. 回退与交付记录

| 触发条件 | 回退操作 |
|---|---|
| 路径迁移后构建失败、插件漏包或扩展无法激活 | 回退本阶段提交，恢复上一版锁文件与对应制品，在干净环境重跑安装和插件验收 |
| 会话迁移中断、所有权冲突或旧版本无法读取 | 停止相关写者，保全故障现场和升级后新增数据。用迁移前备份在隔离目录验证旧版读取，再决定恢复范围，禁止直接覆盖用户新数据 |
| CLI 权限越界、出现凭据泄露或协议重复请求 | 停止受影响入口，回退对应实现。若真实凭据受影响，先撤销或轮换，再用测试凭据复验 |

原计划提到 16 项最终报告，未附原始清单。以下作为可独立执行的交付索引，取得原清单后逐项核对。每项记录提交号、验证环境、结果、证据位置及遗留问题。

| 阶段 | 交付证据 |
|---|---|
| M0 | 01 源提交与许可记录、02 历史归档与发布保护、03 测试基线、04 三份 VSIX 清单 |
| M1 | 05 路径与锁文件变更、06 插件安装升级兼容性 |
| M2 | 07 Node 启动与销毁、08 包边界与插件契约、09 多进程一致性、10 数据回退演练 |
| M3 | 11 CLI 独立安装与端到端结果、12 权限及凭据隔离 |
| M4–M6 | 13 双扩展兼容矩阵、14 SSH 验证、15 ACP 互操作、16 文档与发布交接 |

首轮范围为 01–12，后续阶段覆盖 13–16。未执行的验证单列，不计为通过。

### 参考快照

| 本地只读目录 | 审查时提交 | 许可标识 | 用途 |
|---|---|---|---|
| `ref-pkgs/comonad-vscode-extension/` | `40cde0d` | AGPL-3.0-only | 继承主线及已有实现 |
| `ref-pkgs/deepseek-harness/` | `c66d095` | MIT | 参考 profile、版本化会话迁移和单写者设计 |
| `ref-pkgs/SillyTavern/` | `ee4bd4f` | AGPL-3.0 | 参考插件清单、加载顺序和错误展示 |
