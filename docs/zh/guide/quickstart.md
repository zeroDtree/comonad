# 第一次对话

先选一个你熟悉的小项目，依次验证模型连接、询问一个文件的内容，再审查一次小改动。

Comonad 会把提示词和相关上下文发给你选定的模型服务商。
请先确认项目内容可以交给该服务商处理。
如果你习惯用终端，请直接看 [CLI 上手指南](./cli)。
接入其他编辑器可参考 [ACP 配置](../architecture/acp)。

## 1. 安装扩展

使用 VS Code 1.137 或更新版本，在扩展视图搜索 [Comonad Extension Pack](https://marketplace.visualstudio.com/items?itemName=zeroDtree.comonad-extension-pack)，也可以运行以下命令。

```sh
code --install-extension zeroDtree.comonad-extension-pack
```

打开一个文件夹，确认命令面板中能找到 **Comonad: Open Chat**。
商店版与当前源码可能有差异。
要使用本仓库对应的版本，请从同一份源码[构建并安装两个扩展](../development)。

## 2. 连接模型

运行 **Comonad: Configure Model Provider**。
先决定从哪台电脑向模型服务发请求。

| 哪台电脑能访问模型服务 | 选择 | 哪一侧使用密钥 |
| --- | --- | --- |
| 存放项目的电脑 | **Workspace extension** 或 **Workspace host** | 工作区一侧的扩展宿主 |
| 显示 VS Code 窗口的电脑，例如通过 Remote SSH 开发时运行模型的笔记本 | **Comonad Local** | 本机 |

使用工作区扩展时，先核对向导标题中的保存范围。
如需自行指定，运行 **Comonad: Open Settings**，进入 **Models**，选择 **User** 或受信任的 **Workspace**，再点 **Add provider…**。
选择预设或填写兼容端点，核对地址并配置密钥。
为服务商选择默认模型。
如果服务端没有提供模型列表，可以手填准确的模型 ID。

选择 **Comonad Local** 时，先在本机设置页保存端点，再点 **Set key**。
完整例子见[远程工作区](./remote)。

## 3. 验证连接

运行 **Comonad: Open Chat**。macOS 可按 `Cmd+Alt+C`，Windows 和 Linux 可按 `Ctrl+Alt+C`。
检查输入框旁显示的模型。
如果之前仅保存了服务商，请在这里明确选择模型。

切到 **Chat**，先发一条无需调用工具的消息。

> 请只回复“就绪”。

收到回复表明聊天请求已经成功。
仅能列出模型时，还无法判断聊天接口是否可用。
若出现配置提示，请按[连接排查步骤](./troubleshooting#connection)处理，再自行发送草稿。

## 4. 读一个文件

切换到 **Read**。
输入 `@` 搜索并选中一个已有文件，附上这条提示词。

> 用三句话概括这个文件的用途，指出最能说明它作用的一行。

对照文件检查回答。
如果出现审批卡片，请逐项查看编号和参数，再决定是否允许整组调用。

## 5. 审查一次修改

选一个允许修改的项目，切换到 **Edit**。
用 `@` 选中一份说明文档，提出一个范围明确的请求。

> 请用文件编辑工具把第一段写清楚，保留所有示例，不运行 Shell 命令。

文件工具修改文件后，点击输入框上方的 **Review**。
看过差异再选 **Keep** 保留或 **Undo** 撤销。
待审改动可能已经写入磁盘。
Shell 命令造成的改动不在这份变更记录中，需要另外核对。
详见[审查与撤销](./checkpoints)和[工具权限](./safety)。

## 稍后继续

用 **Comonad: New Session** 新建聊天，再用 **Comonad: Recent Chats** 找回刚才的对话。
发出第一条消息后，聊天才会进入历史。
关闭视图或重新加载窗口前，请另存重要的未发送草稿。

接下来可以[单独更换当前聊天的模型](./models)、[搜索对话并创建分支](./chat)，或[使用项目技能](./skills)。
