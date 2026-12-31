# 架构与开发

从[架构总览](/zh/architecture/overview)了解模块分工。
`apps/vscode/src/app.ts` 和 `apps/cli/src/host/node.ts` 都通过 [`createHarness`](/zh/architecture/harness) 启动。
编辑器 API 留在应用层，领域服务放在 `packages/harness`，可独立安装的插件放在 `plugins/`。
跨包依赖使用 `workspace:*` 并通过公开入口导入。

## 构建与测试

在仓库根目录使用 Node.js 24 和 pnpm 11.9.0。
VS Code 测试需要本地文件系统和桌面会话。
无显示环境的 Linux 可在启动 VS Code 的命令前加 `xvfb-run -a`。
Linux 的 Shell 集成测试需要 Bubblewrap 和创建命名空间的权限。
可在测试环境运行 `bwrap --unshare-net --ro-bind / / -- /usr/bin/true` 检查。
若命令失败，测试会列出跳过的沙箱集成用例，并继续验证命令被拒绝的路径。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm check-types
pnpm lint
pnpm check-artifacts
pnpm check-boundaries
node scripts/sync-vsix-version.mjs --check
pnpm test
pnpm --filter comonad test:pair
```

`pnpm test` 先构建共享依赖，再按工作区发现并运行测试。
编辑器测试在真实扩展宿主中运行。
双扩展模式还会检查本机模型扩展是否存在、激活并完成 RPC 握手。
将 `COMONAD_VSCODE_EXECUTABLE` 设为本机兼容版本的可执行文件绝对路径，即可复用现有安装。
在 VS Code 里按 F5 会先构建双扩展，再启动扩展开发宿主。
若只需调试工作区端，可选择 **Comonad workspace extension**。
**Both extensions** 测试任务会自行构建依赖并检查本机端的 RPC 握手。

依赖构建好后，可单独运行 `pnpm --filter @comonad/harness test` 或 `pnpm --filter @comonad/cli test`。
编辑器资源和插件可以通过 `pnpm watch:esbuild` 监听变更。
修改共享库后请重新运行 `pnpm build:deps`。

### 可选的浏览器检查

依次运行 `pnpm build:editor` 和 `pnpm --filter comonad test:webviews`，用 Chromium 验证聊天、设置和 Comonad Local 界面。
测试加载实际打包的界面，使用模拟 VS Code 消息、临时页面和本地样例，拦截对外部资源的请求。
如果 Playwright 安装在工作区之外，可将 `COMONAD_PLAYWRIGHT` 设为 `playwright-core` 包的绝对路径。
默认浏览器不可用时，可将 `COMONAD_CHROMIUM` 设为兼容的 Chromium 可执行文件路径。
常规 `pnpm test` 已包含 `apps/vscode/node-tests` 里的宿主测试，无需安装 Playwright。

## 添加随包插件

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

POSIX 的终端测试依赖 Python 3。
真实 SSH 回环测试还需要 OpenSSH 和装有 `asyncssh==2.26.0` 的 Python 3.12 虚拟环境。
激活该环境，或将 `COMONAD_SSH_PYTHON` 指向其中的解释器，再运行 `pnpm test:installed-cli --ssh`。
该测试包含一次断连及一次显式恢复。
给 `pnpm test:installed-vsix` 加上 `--baseline DIR`，可使用目录中的三个旧版 VSIX 分别验证仅升级一个扩展和同时升级两个扩展。

`bash scripts/reinstall.sh --build-only` 和 `pnpm package:extension-pack` 将单独的 VSIX 放在仓库根目录。
省略 `--build-only` 时，重装脚本还会将两个扩展安装到编辑器。
`pnpm package:cli` 将 npm 安装包放在 `dist/`。

## 准备版本

在干净的本地 `main` 分支上执行 `pnpm version:bump patch --dry-run` 可预览变更。
正式命令会同步双扩展、扩展包、CLI、根包、安装示例和更新日志。
默认创建本地提交，可用 `--no-commit` 跳过提交。
手动构建工作流会执行验证并上传构建产物。
签名、打标签、发布、部署及仓库切换由仓库所有者另行处理。

## 文档站

请在 `docs/` 下使用 Node.js 22 及独立的 npm 锁文件。

```sh
npm ci
npm run dev
npm run build
```

英文页面位于站点根目录，中文页面位于 `zh/`。
`internal/` 下的本地验证记录不会随站点发布。
根目录和工作区扩展的 README 应保持一致。
