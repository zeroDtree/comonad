<div align="center">

<img src="https://blog.zerodtree.com/comonad/icon.png" width="80" height="80" alt="">

# Comonad

**在 VS Code 和终端里使用的编程助手**

[English](README.md) · [中文文档](https://blog.zerodtree.com/comonad/zh/) · [VS Code 扩展包](https://marketplace.visualstudio.com/items?itemName=zeroDtree.comonad-extension-pack) · [源码](https://github.com/zeroDtree/comonad)

</div>

你可以让 Comonad 跨文件追踪问题、修改代码、运行指定的测试，再逐处审查改动。
模型由你选择，工具权限也由你控制。
Comonad 会把提示词和相关上下文发给选定的服务商。
首次使用需要自行配置模型和凭据。

## 在 VS Code 中开始

使用 VS Code 1.137 或更新版本，在扩展视图搜索 **Comonad Extension Pack**，或运行以下命令。

```sh
code --install-extension zeroDtree.comonad-extension-pack
```

1. 打开命令面板，运行 **Comonad: Configure Model Provider**。
   选择从哪台电脑发出请求，选用预设或填写兼容端点，再选择模型、配置凭据。
2. 运行 **Comonad: Open Chat**。macOS 快捷键为 `Cmd+Alt+C`，Windows 和 Linux 为 `Ctrl+Alt+C`。
   第一次浏览项目时，建议先选 **Read**。
3. 试着问 **「选一个请求，从入口追踪到实际处理它的函数。列出相关文件，并建议一个测试。」**

准备修改代码时，切换到 **Edit**。
审批卡片上的 **Allow once** 和 **Deny** 对列出的整组调用生效。
有可保存的规则时，可以先预览，再选择只在当前聊天中记住。
文件工具留下的改动可以在输入框上方点 **Review** 查看，按需选择 **Keep** 或 **Undo**。
Shell 命令造成的改动请另用版本控制工具检查。

## 安装 CLI

在 macOS 或 Linux 上准备好 Node.js 24。从同一个 [GitHub 发布版本](https://github.com/zeroDtree/comonad/releases/latest) 下载 `comonad-cli-1.4.0.tgz` 和 `SHA256SUMS`，放入空目录。
进入该目录，校验安装包并将 CLI 装到自己的用户目录。

```sh
pkg=comonad-cli-1.4.0.tgz
grep -F "  $pkg" SHA256SUMS | shasum -a 256 -c - &&
  npm install --global --prefix "$HOME/.local" --ignore-scripts "./$pkg"
export PATH="$HOME/.local/bin:$PATH"
comonad --version
```

如需从源码构建，在仓库根目录用 pnpm 11.9.0 依次运行 `pnpm install --frozen-lockfile` 和 `pnpm release:local`。
然后进入 `dist/release/` 运行上面的安装命令。

切换到要使用的项目目录。
以下示例假设已有兼容 OpenAI Chat Completions 的服务。
请替换地址和模型名，通过环境变量 `LOCAL_MODEL_KEY` 提供密钥。
请使用未占用的服务商 ID。第一条命令会替换同名用户配置，并选中该模型。

```sh
comonad config provider lab http://127.0.0.1:8080/v1 --model example --key-env LOCAL_MODEL_KEY
comonad model list
comonad run --json "哪些文件定义了测试命令？"
comonad chat
```

`model list` 只读取本地配置，发送第一条消息才能验证模型连接。
CLI 默认不信任新工作区，`run` 默认只读。

<details>
<summary>安装同一次构建的 VS Code 扩展</summary>

在仓库根目录运行以下命令，安装同一次本地构建生成的两个 VSIX。
重新加载窗口前，请保存草稿并等待当前任务结束。

```sh
code --install-extension ./dist/release/comonad-1.4.0.vsix --force
code --install-extension ./dist/release/comonad-local-1.4.0.vsix --force
```

运行 **Developer: Reload Window**。
使用 Remote SSH、WSL 或容器时，将 **Comonad Agent** 安装在工作区一侧，将 **Comonad Local Model Host** 安装在本机。

</details>

## 选择工作方式

| 我想做什么 | 从哪里开始 |
| --- | --- |
| 找到旧对话或试另一种方案 | 用 **Comonad: Recent Chats** 搜索标题和正文。切到 **All workspaces** 扩大范围，用 **Fork** 创建分支。 |
| 在远程工作区使用本机密钥 | 选择 **Comonad Local** 下的模型。模型请求从本机发出，工具仍在工作区一侧运行。 |
| 查明工具调用被拒绝的原因 | 查看调用卡片，在聊天里用 `/audit <call_id>` 查询决策记录。 |
| 在脚本中运行检查 | 用 `comonad run --json "…"` 逐行读取 JSON，处理最后的 `end` 事件。 |
| 在浏览器里使用 | 在项目里运行 `comonad web`，打开打印出的登录 URL。页面可读取会话、发送或停止回合；审批、提问、信任与服务商密钥留在终端。 |
| 在其他编辑器中使用 | 让支持 ACP v1 的客户端启动 `comonad acp`，通过标准输入输出通信。 |

VS Code 与 CLI 共用同一套 Agent 内核，在同一台电脑上也可以读取同一份用户配置。
两者分别保存聊天记录和密钥。
ACP 使用 CLI 的存储。

## 文档和开发

在线指南 · [聊天](https://blog.zerodtree.com/comonad/zh/guide/chat.html) · [模型](https://blog.zerodtree.com/comonad/zh/guide/models.html) · [工具权限](https://blog.zerodtree.com/comonad/zh/guide/safety.html) · [审查改动](https://blog.zerodtree.com/comonad/zh/guide/checkpoints.html) · [远程开发](https://blog.zerodtree.com/comonad/zh/guide/remote.html)

当前源码对应的指南在 `docs/zh/` 和 `docs/`。
运行 `cd docs && npm ci && npm run dev` 可在本地搜索文档、查看示例和排查问题。
开发编辑器扩展时，在仓库根目录运行 `pnpm build`，然后按 F5。
检查步骤见 `CONTRIBUTING.md`，版本变化见 `CHANGELOG.md`。

项目采用 [AGPL-3.0-only](LICENSE) 许可证。第三方声明见 `NOTICE` 和 `THIRD_PARTY_NOTICES.md`。
