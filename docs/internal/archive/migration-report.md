# Comonad 迁移验收报告

> 本文记录 1.3.1 本地验收。下文的日志和安装包路径仅代表当时的工作区。后续的 [v1.4.0 发布](https://github.com/zeroDtree/comonad/releases/tag/v1.4.0)和仓库迁移见[工程索引](../index.md#历史归档)。
> 后续的[界面实施记录](./ui-implementation.md)和[性能样本](../../zh/guide/performance.md)各有独立的验证范围。

2026-12-31 · 本地验收 · 应用代码 `63368033a046` · 安装包 `1.3.1`

[迁移计划](./plan.md)的 M0–M6 已在本地实施。主线继承 `40cde0d6deaf7e2ea71e359f822395dea998da3c`。验收时尚未修改版本号、推送、打标签、发布或切换站点。旧版与候选包的版本号相同，复核时请用提交号和 SHA-256 区分。

## 交付范围

- `apps/vscode/`、`apps/vscode-local/` 和 `apps/cli/` 负责宿主集成。编辑器继续在扩展进程内运行，保留未保存缓冲区、原生命令、诊断和审查界面。
- `packages/harness/` 统一启动与销毁、工具策略、会话、任务、审批和变更记录。`packages/model-host/`、`packages/protocol/` 与 `packages/comonad-model/` 分别提供模型宿主、桥接协议和服务商适配。
- 独立插件位于 `plugins/math/` 与 `plugins/pdf/`。部署沿用清单中的完整 ID。公式渲染默认启用并尊重卸载决定，PDF 需要显式安装。CLI 没有聊天 Webview，跳过公式渲染。
- SSH 仅转发模型请求。文件工具、Shell、沙箱和检查点均在工作区所在机器上运行。CLI 和 ACP 共用本机历史，编辑器沿用扩展存储。
- 本地成品见 `dist/release/`，精简验收数据见 `dist/verification/`。安装包的校验值、各平台的测试计数和升级用例见 `dist/verification/verification.json`。下表的日志路径以 `.migration/logs/` 为根。工作区以外的检出可按文末命令独立重建。原始日志不进入 Git、VSIX、CLI 或公开网站。

## 先看基线异常

2026 年 12 月 31 日北京时间约 16:56–16:57，未修改的旧版执行双扩展基线测试时，本机模型扩展忽略了 `COMONAD_HOME`，读取了本机既有的服务商配置。日志显示测试走到了真实模型路由。日志位置在实际 HTTP 发送之前，无法据此确定是否向服务商发出了请求、发送了哪些内容或是否计费。此轮结果列为失败。建议仓库所有者核对相应时段的服务商请求记录与用量。原始日志仅保留在本地，分享前需脱敏。

`75e03f6` 修正配置路径和测试发现。后续安装测试使用独立的配置、扩展目录和测试凭据。真实模型验收使用本机独立模型，远程桥接验收使用回环测试服务。恢复演练和混合升级均以隔离后的 M0 为旧版。

## 16 项交付证据

按验收目标归类，提交顺序可从 Git 历史核查。为避免重复实现，部分模型宿主与传输工作随 CLI 并行开发。M0、M1 和 M2 的分阶段结果保留在各自日志中，跨平台完整验收针对最终集成版本执行。

| 编号 | 阶段、提交 | 结果与证据 |
| --- | --- | --- |
| 01 | M0 · `40cde0d` | 继承原主线 20 个提交。`LICENSE` 和 `NOTICE` 保持一致，沿用 AGPL-3.0-only。`THIRD_PARTY_NOTICES.md` 补入新增分发依赖。原参考仓库仍在固定提交且工作区干净。 |
| 02 | M0 · `b40c7b9`、`266004b` | `.migration/extension.bundle` 保全 40 个引用，其中 33 个标签，原主线可达 5 个。已校验完整历史，目标仓库没有导入标签。见 `archive.txt` 和 `final/restore-archive.log`。工作流仅保留检查和手动构建，发布切换由所有者执行。 |
| 03 | M0 · `75e03f6` | 原始单扩展 1067 项通过，双扩展 1034 项通过、33 项失败。补入 12 项漏测并将配对握手独立后，单扩展 1078 项、双扩展 1079 项通过。各有两项显式开启的嵌套用例。见 `baseline/` 和 `m0/`。 |
| 04 | M0 · `75e03f6` | 三个 VSIX 的压缩包、文件列表、清单与校验和保留在 `.migration/artifacts/original/` 和 `.migration/artifacts/m0/`。主扩展、本机扩展和扩展包分别有 608、11、6 个文件。 |
| 05 | M1 · `750a10d`、`c776283` | 纯移动和引用调整分开提交。干净检出验证冻结锁文件。三个 VSIX 文件名列表与公开声明均与 M0 一致。单扩展 1079 项、双扩展 1080 项通过。见 `m1-clean/` 与 `.migration/artifacts/m1/`。 |
| 06 | M1 · `4bc2d20`、`8be0eb6`、`46549af` | 验证清单错误、重复 ID、缺失资源、开发监听、公式排版、PDF 第 2 页、禁用、卸载重启、重新安装及第三方文件保留。见 `dev-fixed/updates.log`、`final/test.log`、`final/fresh.log` 和 `final/upgrades.log`。 |
| 07 | M2a · `826ca50`、`6be6ada`、`3291db9` | 无 VS Code 的 Node 进程启动真实服务树，首轮发现工具和测试 MCP，完成回合、取消和销毁。检查点界面和命令桥留在编辑器。单扩展 1089 项、双扩展 1090 项通过。见 `m2a-clean/`、`m2a-nested/nested.log`。 |
| 08 | M2b · `2bb77e6`、`d16230f`、`ddffbf4`、`463a8e6`、`2901bac` | 共享包与插件独立构建。修正冻结安装发现的锁文件缺项。工作区外消费测试覆盖浏览器、插件和完整宿主。依赖检查覆盖源码、声明及实际打包图。DSH 契约限工具注册、工具事件和 schemastery。见 `m2b-clean/`、`final/boundaries.log`。 |
| 09 | M2c · `f3f9be4`、`941a544`、`9ae46ea`、`48de109` | 根会话与子任务共用写者租约和代次，过期写者不能回写。覆盖并发争用、崩溃接管、失效 ID、同一时钟刻度内等长编辑、另一个进程无副作用列举含队列和未读通知的历史。见 `m2c2/`、`final/test.log`、`linux/debian-stress.log`。 |
| 10 | M2c · `74eaf92` | 保留会话 JSON，SQLite 仅协调所有权。用 M0 实际编解码器验证模拟中断、原文件完整、重试、旧版读取备份及新保存数据。未来格式拒绝写入。见 `final/rollback.log`、`linux/debian-rollback.log`、`linux/runner-rollback.log`。 |
| 11 | M3 · `bd89eb9`、`4e782b0`、`b2ad37f`、`bc7cfb3` | 在仓库外安装 CLI，验证 JSON Lines 单终止事件、终端审批、拒绝、提问、取消、恢复、插件隔离与离线查询。Node 24 与最低版本均通过 38 项。真实模型返回 `HELLO`，重启后读回相同内容。见 `final/installed-cli.log`、`final/cli-min.log`、`final/real.log`。 |
| 12 | M3 · `ec96c2f`、`8f9bb8a`、`802ba9e`、`c17fb18`、`270d65c` | 验证信任和权限交集、旧会话与子任务上限、目录所有权、凭据优先级与 `0600`、子进程环境、分片脱敏、审计及日志。沙箱无法启动时 CLI 不授予命令工具。见 `final/test.log`、`linux/ubuntu-delivery.log`。 |
| 13 | M4a · `7156833`、`346fbbf`、`4915982`、`98fa8d1`、`63368033a046` | 仅升级主扩展、仅升级本机扩展、同时升级三种组合均验证 RPC v3 握手、分块、流式、取消、重连、丢失响应、超时和静默补全。结果未知时暂停，避免自动重发。见 `final/upgrades.log`、`final/nested.log`。 |
| 14 | M4b · `f19a846`、`1dc24e8`、`cd95a76` | 覆盖认证失败、过期、重放、连接隔离、并发额度及断连清理。真实 OpenSSH 反向转发验证显式恢复。VS Code Remote-SSH 在同一台 Mac 的独立主目录和服务端上完成一次回环推理，远端未收到提供商测试密钥。见 `final/installed-cli.log` 和 `final/remote.log`。 |
| 15 | M5 · `f7c6440`、`141a0e3`、`9b618bb` | 锁定 ACP v1 与 TypeScript SDK 2.16.1。11 项客户端进程测试覆盖创建、加载、恢复、流式、审批、取消、计划和可选扩展。分支、任务图、待审变更及保留和撤销使用协商后的命名空间方法。见 `apps/cli/tests/acp.test.ts` 和 `final/installed-cli.log`。 |
| 16 | M6 · `266004b`、`ea1fb5a`、`7ed9f00`、`f77ccf8` | 中英文架构与使用说明、开发调试、路线图和交接已更新。构建文档站并检查链接、深浅主题和移动端布局。见 `final/links.log`、`final/pages.log` 和 `final/verify.log`。 |

## 最终验证矩阵

均为 arm64、本地文件系统、独立工作树。根工作区使用 Node.js 24.24.0 和 pnpm 11.9.0，文档站使用 Node.js 22.24.0 和独立 npm 锁文件。两台 Linux 虚拟机未挂载宿主源码目录。用相同 Git 提交分别安装、编译、打包和验收。

| 环境 | `pnpm test` 通过 | 双扩展通过 | 嵌套编辑器另跑 | Node 22.16.0 安装版 CLI | Node 22.16.0 Harness |
| --- | ---: | ---: | ---: | ---: | ---: |
| macOS 27.3.1、VS Code 1.151.1 | 1289 | 193 | 2 | 38 | 757 |
| Debian 13、VS Code 1.148.0 | 1288 | 193 | 2 | 38 | 756 |
| Ubuntu 24.04.5、VS Code 1.148.0 | 1280 | 193 | 2 | 38 | 748 |

三套常规测试均无失败。macOS 的 1289 项包括仓库脚本 7、模型 249、协议 6、模型宿主 17、本机扩展 14、Harness 757、公式插件 4、PDF 插件 5、CLI 38 和编辑器 192。单、双扩展套件各有两项相同的显式开启用例，单独运行一次。双扩展、嵌套编辑器、最低运行时及安装包复验有重叠，表中各列不能相加。

Linux 均跳过 1 项 macOS Apple Events 测试。Ubuntu 的普通 Node 进程受系统命名空间策略限制，另跳过 8 项依赖真实沙箱的 Harness 集成测试。这些用例已在 Debian 和 macOS 上运行。Ubuntu 运行了命令拒绝分支，使用系统允许的编辑器安装路径验证嵌套测试。未关闭系统的安全策略。嵌套编辑器在 Linux 使用独立 Xvfb，避免共享宿主显示器。未进行 Windows 或 x64 实机验证。

macOS 证据位于 `.migration/logs/final/`，Linux 证据位于 `.migration/logs/linux/{debian,ubuntu}-delivery.tgz` 及同名日志。另见 `.migration/logs/linux/{debian,runner}-nested-delivery.log`。脚本 `scripts/check-boundaries.mjs` 在构建后检查 552 个源文件和声明文件、260 个 Node 打包输入、108 个浏览器打包输入。文档共 47 个 HTML 页面、2085 个内部链接，无断链。浏览器检查桌面亮色和手机深色共 94 个页面组合，并对含图页面切换主题。

## 如何核对制品

| 制品 | 用途 | 本次清单 |
| --- | --- | ---: |
| `comonad-1.3.1.vsix` | VS Code 工作区扩展，50 个命令 | 609 个文件 |
| `comonad-local-1.3.1.vsix` | VS Code 本机模型扩展，4 个命令 | 13 个文件 |
| `comonad-extension-pack.vsix` | 同时引用两个扩展 ID | 6 个文件 |
| `comonad-cli-1.3.1.tgz` | `comonad` 与 `comonad-ssh`，包含 ACP 服务端 | 74 个文件 |

与 M0 相比，主扩展去掉仅供旧测试读取的 `extension/packages/comonad-model/package.json`。两个扩展都加入 `dist/NOTICE` 和 `dist/THIRD_PARTY_NOTICES.md`。扩展包清单未变。三个 VSIX 的命令、视图、激活条件、扩展标识和其他公开声明均保持一致。主扩展和 CLI 中两个插件的 67 个文件逐字节相同，包含 60 个字体文件。

请用对应构建产生的 `SHA256SUMS` 验证同批产物。本地交付的 `SHA256SUMS` 本身的 SHA-256 为 `cb55e56035b1ad6a05b45c1cfed0624dc5bd091e51fc029a104ff56224caeee3`。不同平台和不同构建时间的压缩包校验和可以不同。CLI 安装时 npm 还会解析两个公开依赖 `@agnai/web-tokenizers` 与 `gpt-tokenizer`。CLI 不依赖未分发的 workspace 私有包。

```sh
pnpm install --frozen-lockfile
pnpm --filter comonad-plugin-pdf... build
pnpm --filter comonad-plugin-math... build
pnpm check-types
pnpm lint
pnpm check-boundaries
pnpm check-artifacts
node scripts/sync-vsix-version.mjs --check
pnpm test
pnpm --filter comonad test:pair
COMONAD_RUN_NESTED_E2E=1 pnpm --filter comonad exec vscode-test --grep 'minimal VS Code test|VS Code suite runs inside'
pnpm release:local
(cd dist/release && shasum -a 256 -c SHA256SUMS)
pnpm test:installed-cli --ssh
pnpm test:installed-vsix
```

无显示器的 Linux 在编辑器命令前加 `xvfb-run -a`。SSH 验收需 OpenSSH、Python 3.12 和 `asyncssh==2.26.0`。详见[开发说明](../../zh/development.md)。重建旧版时另取 `75e03f6` 的干净工作树并在其中冻结安装，运行 `bash scripts/reinstall.sh --build-only` 和 `pnpm package:extension-pack`。回到当前版本执行以下命令，其中 `M0_DIR` 指向该工作树。

```sh
node scripts/check-session-rollback.mjs "$M0_DIR"
pnpm test:installed-vsix --baseline "$M0_DIR"
(cd docs && npm ci && npm run build)
```

## 验收时的决策与交接

1. **宿主与协议**　保留 VS Code 进程内适配。ACP 已能独立运行，编辑器缓冲区和审查冲突仍需原生宿主处理。完整宿主类型消费使用 TypeScript 的 `moduleResolution: "bundler"`。Cordis 的声明含无扩展名导入，严格 Node ESM 解析有限制。浏览器入口和插件契约已通过 NodeNext 验证。
2. **真实环境边界**　Remote-SSH 0.128.0 使用真实 VS Code 客户端、服务端和 OpenSSH，网络路径为同机回环。它验证连接与凭据隔离，未验证异地网络、跳板机或企业代理。真实推理使用本地 MLX 和 `mlx-community/Qwen2.5-0.5B-Instruct-4bit`。早期算术样例回答有误，最终验收检查流式数据与会话读回，模型回答质量不在验收范围内。
3. **权限与恢复**　POSIX 凭据文件未加密，须保持私有。Windows 使用环境凭据与单次信任。进程内插件与宿主同权。模型响应丢失后会暂停，显式重试可能再次计费。回退前停止所有写者，保全会话、附件、检查点及 SQLite 伴随文件，在隔离副本验证旧版读取，保留升级后新增内容。详见[迁移与恢复](../../zh/architecture/migration.md)与[安全说明](../../zh/architecture/security.md)。
4. **当时的发布交接**　仓库所有者需在正式发布前确定新版本，更新 Marketplace 的 OIDC 信任、仓库与文档链接、站点基路径和旧仓迁移说明，核对旧仓新增修复。CI 已在本地执行对应检查并通过工作流静态校验，未在 GitHub 上触发远端作业。正式推送、签名、打标签、发布、部署与旧仓归档需另行执行。
