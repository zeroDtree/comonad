# 迁移与恢复

源码按应用、共享库和可独立构建的插件分组。
编辑器扩展 ID 仍为 `zeroDtree.comonad`、`zeroDtree.comonad-local` 和 `zeroDtree.comonad-extension-pack`。
本地 CLI 安装包名为 `@comonad/cli`，提供 `comonad` 和 `comonad-ssh` 两个命令。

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
CLI 的插件根目录为 `~/.comonad/state/extensions/`。
它可以加载 PDF，缺少聊天 Webview 时跳过公式渲染。

## 数据位置

- 工作区扩展使用 VS Code 的 `globalStorageUri` 保存会话、附件、检查点、记忆、审计和临时数据。
- CLI 与 ACP 在同一台机器上共用 `~/.comonad/state/`。
  用户设置来自 `~/.comonad/settings.json`，可信工作区的设置来自 `<workspace>/.comonad/settings.json`。
- VS Code 本机模型扩展读取 `~/.comonad-local/settings.json`。
  编辑器将服务商密钥单独保存在 SecretStorage，CLI 遵循自己的[凭据规则](./security)。
- `COMONAD_HOME` 替换上述用户配置路径中的主目录，不改变 VS Code 的扩展存储位置。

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

本次迁移保留会话 JSON 格式，另用[所有权数据库](./harness#单写者)协调并发写入。
编辑器和 CLI 不会自动互相转换历史。
如果怀疑密钥泄露，应撤销或轮换受影响的密钥，再用测试凭据复验。
