# 迁移与恢复

源码按应用、共享库和可独立构建的插件分组。
编辑器扩展 ID 仍为 `zeroDtree.comonad`、`zeroDtree.comonad-local` 和 `zeroDtree.comonad-extension-pack`。
本地 CLI 安装包名为 `@comonad/cli`，提供 `comonad` 和 `comonad-ssh` 两个命令。

## 辨认当前使用的安装

在要使用的工作区执行以下检查。
检查远端 CLI 时请在远端终端执行。

```sh
comonad --version
comonad config show
comonad session list --json
comonad plugin list --json
```

远程 VS Code 窗口要分别查看本地和远端的扩展列表。
工作区扩展保存会话，Comonad Local 管理客户端一侧的模型服务商。
扩展包按 ID 引用这两个扩展。
手动安装本地构建时，请选择同一次构建生成的两个实际扩展 VSIX。
如果两次构建的版本号相同，可用 `SHA256SUMS` 区分。

## 插件路径

| 阶段 | 公式渲染 | PDF 解析 |
| --- | --- | --- |
| 源码 | `plugins/math/` | `plugins/pdf/` |
| 清单 ID | `comonad-plugin-math` | `comonad-plugin-pdf` |
| 编辑器暂存 | `apps/vscode/packages/comonad-plugin-math/` | `apps/vscode/packages/comonad-plugin-pdf/` |
| VSIX 内部 | `extension/packages/comonad-plugin-math/` | `extension/packages/comonad-plugin-pdf/` |
| 编辑器用户安装 | `~/.comonad/plugins/comonad-plugin-math/` | `~/.comonad/plugins/comonad-plugin-pdf/` |

手动安装时选择随包插件或已构建的目录。
保留原有 `cordis.yml` 和 `plugins/.defaults.json`。
用户从未作过选择时，编辑器首次运行会安装公式插件。
此前禁用或卸载的默认插件会保持关闭。
PDF 插件需要用户明确安装。

CLI 的 npm 包在 `dist/plugins/` 下附带同一组 ID。
配置文件 `cordis.yml` 位于 `~/.comonad/state/extensions/`，已安装的副本位于该目录下的 `plugins/` 子目录。
用 `comonad plugin list --json` 区分随包提供的条目和已经启用的副本。
它可以加载 PDF，缺少聊天 Webview 时跳过公式渲染。

## 数据位置

- 工作区扩展使用 VS Code 的 `globalStorageUri` 保存会话、附件、检查点、记忆、审计和临时数据。
- CLI 与 ACP 在同一台机器上共用 `~/.comonad/state/`。
  用户设置来自 `~/.comonad/settings.json`，可信工作区的设置来自 `<workspace>/.comonad/settings.json`。
- VS Code 本机模型扩展读取 `~/.comonad-local/settings.json`。
  编辑器将服务商密钥单独保存在 SecretStorage，CLI 遵循自己的[凭据规则](./security)。
- `COMONAD_HOME` 替换上述用户配置路径中的主目录，不改变 VS Code 的扩展存储位置。

### 备份范围

| 数据 | 如何处理 |
| --- | --- |
| `sessions/*.json` 及关联附件、变更记录和状态 | 一起备份完整存储目录，包含子任务 |
| `sessions/.ownership.sqlite` 及 SQLite 伴随文件 | 先关闭所有写入方，随存储目录一起保留，不要通过编辑它们解除占用 |
| VS Code 全局存储里的 `.session-history-v1` | 可选摘要索引，编辑器可从会话文件重建。标题和路径需要保密 |
| 设置与插件选择 | 分别备份用户、工作区、本机模型设置，以及插件配置和自定义包 |
| 密钥和信任 | 单独处理。复制会话 JSON 不会带走 SecretStorage 中的值。在目标机器重新核对 POSIX 信任 |

即使项目中没有密钥，CLI 配置目录也可能含有明文凭据。
转移私有配置前请查看[凭据处理](./security#凭据)。

## 升级与回退

1. 关闭活动客户端，完整备份相关存储和配置。
   包括附件、审查记录及 SQLite 相关文件。
   备份也需要私有权限。
2. 安装来自[同一次已校验构建](/zh/development)的制品。
   打开目标工作区，检查插件状态和模型连接。
   CLI 可用 `comonad session list --json` 只读查看会话。
3. 如果新版本无法启动，可切换回上一组制品。
   遇到存储异常时先停止所有写入者，另行保全升级后的数据。
   在隔离环境下用旧版试读备份副本，验证后再决定恢复范围。
4. 保留备份后新增的工作，避免用覆盖活动目录的方式解除锁定。
   本机原进程崩溃后可接管会话。
   已失去所有权的进程需要重新启动。
   遇到未知的新格式时拒绝写入。

安装两个 VSIX 后，先保存未发送的草稿，等待运行中的回合结束或主动取消，再执行 **Developer: Reload Window**。
使用远程工作区时，请分别核对两端的[扩展位置](/zh/guide/remote)。
恢复正常工作前，核对一条旧对话、一项待审查变更，再用一个新的临时会话测试。

本次迁移保留会话 JSON 格式，另用[所有权数据库](./harness#单写者)协调并发写入。
编辑器和 CLI 不会自动互相转换历史。
如果怀疑密钥泄露，应撤销或轮换受影响的密钥，再用测试凭据复验。
