# 架构与开发

<span id="关键接缝">从[架构总览](/zh/architecture/overview)</span>了解模块分工。
<span id="源码布局">`apps/vscode/src/app.ts`</span> 和 `apps/cli/src/host/node.ts` 都通过 [`createHarness`](/zh/architecture/harness) 启动。
编辑器 API 留在应用层，领域服务放在 `packages/harness`，可独立安装的插件放在 `plugins/`。
跨包依赖使用 `workspace:*` 并通过公开入口导入。

## 首次运行

在仓库根目录使用 Node.js 24 和 pnpm 11.9.0。
工作区扩展要求 VS Code 1.137 或更新版本。

```sh
pnpm install --frozen-lockfile
pnpm build
node apps/cli/dist/comonad.cjs --version
node apps/cli/dist/comonad.cjs --help
```

在 VS Code 打开仓库根目录，选择 **Comonad + Local Model Host**，按 F5。
**Build extensions** 任务先运行 `pnpm build:editor`，再启动两个扩展。
在开发窗口依次执行 **Comonad: Open Chat** 和 **Comonad: Open Settings**。
如需单独调试工作区一侧，可选择 **Comonad workspace extension** 启动配置。
手动测试服务商前，请将 `COMONAD_HOME` 指向检出目录之外的空私有目录，再启动应用。
这会重定向用户配置，扩展存储和 SecretStorage 仍由 VS Code 管理。
自动测试使用内置测试数据，避免依赖个人凭据。

## 构建与测试

VS Code 测试需要本地文件系统和桌面会话。
无显示环境的 Linux 可在启动 VS Code 的命令前加 `xvfb-run -a`。
Linux 的 Shell 集成测试需要 Bubblewrap 和创建命名空间的权限。
可在测试环境运行 `bwrap --unshare-net --ro-bind / / -- /usr/bin/true` 检查。
若命令失败，测试会列出跳过的沙箱集成用例，并继续验证命令被拒绝的路径。

```sh
pnpm check-types
pnpm lint
pnpm check-artifacts
pnpm check-boundaries
node scripts/sync-vsix-version.mjs --check
diff -q README.md apps/vscode/README.md
diff -q README.zh-CN.md apps/vscode/README.zh-CN.md
pnpm test
pnpm --filter comonad test:pair
```

`pnpm test` 先构建共享依赖，再按工作区发现并运行测试。
编辑器测试在真实扩展宿主中运行。
双扩展模式还会检查本机模型扩展是否存在、激活并完成 RPC 握手。
将 `COMONAD_VSCODE_EXECUTABLE` 设为本机兼容版本的可执行文件绝对路径，即可复用现有安装。
此处要使用桌面程序的可执行文件，例如 macOS 上的 `/Applications/Visual Studio Code.app/Contents/MacOS/Code`。
未指定路径时，扩展测试启动器会查找缓存的 VS Code 1.148.0。
**Both extensions** 测试任务会自行构建依赖并检查本机端的 RPC 握手。

### 按改动范围选择检查

单独检查某个包之前先运行 `pnpm build:deps`。
跨应用的改动在合并前还要运行全量测试。

| 改动 | 命令 |
| --- | --- |
| 会话所有权、历史索引、策略、工具 | `pnpm --filter @comonad/harness test` |
| 服务商目录、通信协议 | `pnpm --filter @comonad/model test` |
| 模型 RPC 与流式传输 | `pnpm --filter @comonad/protocol --filter @comonad/model-host test` |
| CLI、JSON Lines、ACP | `pnpm --filter @comonad/cli test` |
| 模拟 Webview 消息测试编辑器宿主 | `(cd apps/vscode && node ../../scripts/test-node.mjs node-tests)` |
| 本机模型宿主 | `pnpm --filter comonad-local test` |

检查延迟回归时，首次交互和重复操作都要测。
`session-history.test.ts` 检查重启后的读取，`chat-target.test.ts` 验证流式消息，`settings-layers.test.ts` 覆盖并发编辑与探测。
如何理解测量结果，见[性能指南](/zh/guide/performance)。

编辑器资源和插件可以通过 `pnpm watch:esbuild` 监听变更。
修改共享库后请重新运行 `pnpm build:deps`。

### 嵌套沙箱测试

两项嵌套编辑器测试需要单独启用。
宿主支持且沙箱可用时，可运行 **Nested sandbox checks** 任务或使用下方命令。
Broker 在临时副本中启动嵌套进程，使用独立配置目录。
请将源仓库放在可写临时目录树之外。

```sh
COMONAD_RUN_NESTED_E2E=1 pnpm --filter comonad test:broker
```

若启动器报 `UnixSocketPathTooLong`，请将 `COMONAD_SCRATCH` 设为路径较短的专用物理目录。
测试 Shell 无网络时，请通过 `COMONAD_VSCODE_EXECUTABLE` 指定已安装的编辑器。

### 可选的浏览器检查

依次运行 `pnpm build:editor` 和 `pnpm --filter comonad test:webviews`，用 Chromium 验证聊天、设置和 Comonad Local 界面。
测试加载实际打包的界面，使用模拟 VS Code 消息、临时页面和本地样例，拦截对外部资源的请求。
如果 Playwright 安装在工作区之外，可将 `COMONAD_PLAYWRIGHT` 设为 `playwright-core` 包的绝对路径。
默认浏览器不可用时，可将 `COMONAD_CHROMIUM` 设为兼容的 Chromium 可执行文件路径。
常规 `pnpm test` 已包含 `apps/vscode/node-tests` 里的宿主测试，无需安装 Playwright。

## <span id="插件包">添加随包插件</span>

1. 在 `plugins/` 下新增独立工作区，可参考 `plugins/math` 和 `plugins/pdf`。
   声明稳定的 `name`、位于 `dist/` 内的 JavaScript 入口 `main`、`comonad.plugin: true` 和所需能力 `comonad.requires`。
2. 在包内声明测试、构建、lint 和类型检查。
   只从 `@comonad/harness/plugin-api` 引用内核插件契约。
   在清单中声明浏览器资源。
3. 单独构建插件及其依赖，无需先构建应用。

```sh
pnpm --filter comonad-plugin-pdf... build
pnpm --filter comonad-plugin-math... build
```

`scripts/plugins.cjs` 自动发现清单，校验插件 ID、入口和必要资源。
编辑器将运行文件暂存到 `apps/vscode/packages/<id>/`，CLI 暂存到 `apps/cli/dist/plugins/<id>/`。
手动安装时要选择已构建的运行目录，详见[插件路径](/zh/architecture/migration#插件路径)。

## 打包与验证

`pnpm package` 执行生产构建。
`pnpm release:local` 构建依赖，执行 VSIX 打包前的生产构建，并打包 CLI。
输出在 `dist/release/`，包括三个 VSIX、一个 CLI 安装包和 `SHA256SUMS`。
该命令不改动编辑器用户配置，也不访问远端仓库。

```sh
pnpm release:local
(cd dist/release && shasum -a 256 -c SHA256SUMS)
pnpm test:installed-cli
pnpm test:installed-vsix
```

Linux 上可使用等价的校验命令 `(cd dist/release && sha256sum --check SHA256SUMS)`。
CLI 安装测试将压缩包和运行依赖装入临时项目。
VSIX 安装测试比对实际加载的 JavaScript 和安装包，连接本地模拟流式服务，再用隔离配置重启编辑器。
即使两次构建版本号相同，也能发现加载了旧扩展。

POSIX 的终端测试依赖 Python 3。
真实 SSH 回环测试还需要 OpenSSH 和装有 `asyncssh==2.26.0` 的 Python 3.12 虚拟环境。
激活该环境，或将 `COMONAD_SSH_PYTHON` 指向其中的解释器，再运行 `pnpm test:installed-cli --ssh`。
该测试包含一次断连及一次显式恢复。
给 `pnpm test:installed-vsix` 加上 `--baseline DIR`，可使用目录中的三个旧版 VSIX 分别验证仅升级一个扩展和同时升级两个扩展。

`bash scripts/reinstall.sh --build-only` 和 `pnpm package:extension-pack` 将单独的 VSIX 放在仓库根目录。
省略 `--build-only` 时，重装脚本还会将两个扩展安装到编辑器。
`pnpm package:cli` 将 npm 安装包放在 `dist/`。

要在本机使用已验证的构建，请从 `dist/release/` 安装两个实际扩展的 VSIX。
覆盖同版本构建时，给每条 `code --install-extension` 命令加上 `--force`。
保存未发送的草稿，等待运行中的回合结束，再执行 **Developer: Reload Window**。
重新构建前，将上一版安装包保存在 `dist/release/` 之外。
数据备份和回退见[迁移与恢复](/zh/architecture/migration)。

### 清理生成文件

先停止测试监听和文档开发服务器，再在**仓库根目录**执行命令。

| 命令 | 作用 |
| --- | --- |
| `pnpm run clean --dry-run` | 预览待删除的路径。保留 `run`，让 pnpm 把预览参数传给清理脚本。 |
| `pnpm clean` | 清理 CLI、VS Code、模型库和 Harness 的测试输出、VitePress 缓存和生成站点，以及根目录的 Comonad VSIX 安装包。 |
| `pnpm clean:vsix` | 只清理根目录的 Comonad VSIX 安装包。 |

根目录的清理脚本保留依赖、开发构建、`dist/` 下的发布包和本机备份。
如果要保留根目录中的某个 VSIX，请先把它移入备份目录。

## <span id="发布">准备版本</span>

在 `CHANGELOG.md` 开头的 `Unreleased` 里写好面向用户的变更说明，提交后在干净的 `main` 分支上预览。本例升级次版本。

```sh
pnpm version:bump minor --dry-run
pnpm version:bump minor
git show --stat HEAD
git push origin main
```

脚本同步五份清单和安装示例，将 `Unreleased` 转成本版记录并创建本地提交。该节为空时会使用提交标题。
用 `--notes` 单独指定本版说明可保留待发布内容，`--no-commit` 方便提交前检查。
推送 `release: x.y.z` 提交后，CI 还会验证会话回退和新旧扩展混装。
也可以手动运行 [Publish Comonad](https://github.com/zeroDtree/comonad/actions/workflows/publish.yml) 演练。手动运行只会上传供下载的 `comonad-archives`。

**下面的标签推送会公开发布。** 确认上述提交通过 CI 且版本无误后，在该提交执行以下命令。

```sh
tag="v$(node -p "require('./package.json').version")"
git tag -a "$tag" -m "$tag"
git push origin "refs/tags/$tag"
```

工作流再次构建并测试，核对标签、安装包、校验值和版本说明。
它通过 Marketplace 可信发布依次上传两个扩展和扩展包，再把同一批 VSIX、CLI 压缩包和 `SHA256SUMS` 附到 GitHub Release。
发布策略绑定 `zeroDtree/comonad`、`publish.yml` 和 `marketplace` 环境。
上传中断时，在原运行中重试失败的任务，复用同一批安装包。Marketplace 客户端会跳过已上传的同版本扩展。

## <span id="文档">文档站</span>

请在 `docs/` 下使用 Node.js 22 及独立的 npm 锁文件。

```sh
npm ci
npm run dev
```

停止开发服务器，或在 `docs/` 下打开另一个终端，检查生产构建。

```sh
npm run build
npm run preview
```

英文页面位于站点根目录，中文页面位于 `zh/`。
`internal/` 下的本地验证记录不会随站点发布。
根目录的 `README.md`、`README.zh-CN.md` 应分别与 `apps/vscode/` 中的对应文件保持一致。

`main` 分支上的 `docs/` 或[部署工作流](https://github.com/zeroDtree/comonad/actions/workflows/deploy-docs.yml) 有变更时，GitHub Pages 会将通过检查的文档发布到 [中文站](https://blog.zerodtree.com/comonad/zh/) 和 [英文站](https://blog.zerodtree.com/comonad/)。
如需重新部署，请在工作流中对 `main` 选择 **Run workflow**。拉取请求仅构建和检查文档。

<span id="贡献">提交前请阅读[贡献指南](https://github.com/zeroDtree/comonad/blob/main/CONTRIBUTING.md)。</span>
<span id="下一步">继续了解[模型配置](/zh/guide/models)、[对话执行流程](/zh/guide/graphs)和[扩展机制](/zh/guide/extend)。</span>
