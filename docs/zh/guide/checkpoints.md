# 检查点与审查

Comonad 编辑文件后，点输入框上方的 **Review**，或按 `Cmd+Alt+D`（macOS）或 `Ctrl+Alt+D`（其他平台）。
先对照上下文审查修改，再决定保留哪些内容。

- **Keep** 接受选中的改动，将其作为后续审查的基准。
- **Undo** 将选中的改动恢复到之前的内容。
- **Review** 打开待处理文件和差异，不会自动接受改动。

文件工具执行时就会将修改写入磁盘。
变更日志保存在项目之外，每次跟踪的写入都会记录修改前后的内容。
日志不会更改 Git 暂存区或提交记录。
命令行造成的变更仍需用 Git 单独检查，暂存和提交也由你决定。

```mermaid
flowchart LR
  Write["write_file · edit_text<br/>edit_ranges"] --> Journal["变更日志<br/>改前 + 改后"]
  Journal --> Pending["待处理列表<br/>输入框上方"]
  Pending --> Keep["Keep<br/>写入审查基准"]
  Pending --> Undo["Undo<br/>恢复内容"]
  Pending --> Review["Review 标签页<br/>文件列表 + diff"]
  Prompt["编辑提示词 · Regenerate"] --> Restore["恢复已跟踪的文件"]
  Restore --> Journal
```

## 待处理变更

| 入口 | 可执行的操作 |
| --- | --- |
| 输入框上方的列表 | 展开可查看路径和 `+N −M` 行数。点击文件打开 **File Review**，也可对整个可见列表执行 **Keep** 或 **Undo**。 |
| **Review Changes** 标签页 | 查看每处改动及前后各三行上下文。可以按块、按文件或对所有文件操作。点击行号定位到真实文件。 |
| **File Review** 标签页 | 在实际文档中查看绿色新增行和红色删除行，直接修改文件或使用每块下方的操作按钮。 |

这三个入口共用一份日志。
在一个视图中接受某个改动块，其他视图也会移除该待处理项。
关闭标签页不会丢失尚未处理的改动。
全部处理完后，输入框上方显示 **reviewed** 列表，最近处理的文件排在最前。
下一次有新的写入记录时，列表会切回待处理状态。

### 审查单个文件

点待处理文件路径，或运行 **Comonad: Review Changed File**。
此标签页使用 VS Code 的实际文档，支持保存、撤销、重做和关闭提示。
**Open in Editor** 会在同一编辑器组打开该文档的另一个视图，两边同步更新。
用 **Next Change**（`F8`）手动跳到下一处改动。
如果希望在执行 **Keep** 或 **Undo** 后留在原处，请关闭默认开启的 **Auto Jump**。

### 保护其他修改

| 提示 | 建议操作 |
| --- | --- |
| **Unsaved** | 先保存编辑器中的修改。此时该文件的改动块和文件操作不可用。任何待处理文件未保存时，**Keep All** 都会拒绝执行。 |
| **External edit** 或 **Changed outside** | 仔细核对差异。你自己保存的修改可能和 Agent 的修改出现在同一块中。 |
| 多个文件有外部修改 | 用 **Choose per file** 逐个选择覆盖范围，或取消操作。**Restore all** 会丢弃这些外部修改。 |

**Keep File** 接受当前磁盘上的文件，包括外部修改。
**Undo File** 会在恢复外部修改过的文件前询问。
仍然可以逐块审查，但若编辑器缓冲区落后于磁盘，Comonad 会拒绝撤销该块。

### 查找隐藏的文件和子 Agent 的修改

工作区 `.comonad` 下的文件（包括计划）默认不出现在待处理列表、审查页和批量操作中。
这些文件仍保留在日志里。
可以关闭 **Settings → UI → Review → Hide .comonad files from review**，或用 **Comonad: Review Changed File** 打开单个文件。
自定义到 `.comonad` 以外的 `planDirectory` 仍然可见。

子 Agent 通过文件工具写入的变更归入**主聊天**，使用同一组恢复点。
同一路径上受跟踪的写入会依次执行，不同路径可以并行修改。
每个子 Agent 的测试命令使用各自的临时目录。

## 恢复一个回合

| 操作 | 对文件的影响 |
| --- | --- |
| 编辑并重新发送提示词 | 有恢复点时，勾选 **Restore tracked files too (excludes shell changes)** 可恢复从该提示词起的受跟踪写入。 |
| 重新生成最新回复 | **Regenerate** 保留工作区现状。**Regenerate and restore files** 先恢复受跟踪的内容，再重新生成。 |
| 删除消息 | 文件留在磁盘上。待处理的写入仍可审查。 |
| 派生聊天（Fork） | 新聊天拥有独立的检查点记录。两个聊天仍使用同一批工作文件。 |
| 生成摘要 | 原始消息和恢复点保留。 |

与撤销一样，恢复操作会先检查未保存的文档和外部修改。
删除回合会移除该回合的恢复点。
此前保留的恢复点仍能覆盖其后受跟踪的写入。

## 限制

- `run_shell` 等命令造成的修改不进日志，请用 Git 查看状态和差异。
  `run_shell_test` 只能写入临时目录。
- `checkpoints` 默认开启。
  关闭后会停止记录新的写入。
  禁用检查点插件还会一并移除服务、审查命令和快捷键。
- 从旧快照机制升级后，加载日志时会清理已废弃的影子存储。
  旧会话仍有聊天记录，但无法恢复到早期的文件状态。
  升级前请看[迁移与恢复](/zh/architecture/migration)。

## 命令

| 命令 | 用途 |
| --- | --- |
| **Comonad: Review Changes**（`Cmd+Alt+D` / `Ctrl+Alt+D`） | 打开文件列表与差异 |
| **Comonad: Review Changed File** | 在可编辑的审查标签页中打开一个文件 |
| **Comonad: Keep All Changes** 或 **Comonad: Undo All Changes** | 处理全部可见的待处理文件 |
| `/review [focus]` | 请 Agent 以只读模式审查待处理变更 |

## 下一步

- [上下文](/zh/guide/context) —— 压缩与恢复点
- [安全](/zh/guide/safety) —— agent 能写什么
- [设置](/zh/reference/settings#检查点) — `checkpoints` 键
