# 图

**回合图**控制从一条提示词到 Agent 最终回复之间的执行步骤。
大多数情况下，使用内置回合图即可。
需要把工作分给多个 Agent 时，请看[任务图](/zh/guide/orchestration)。
需要调整执行权限时，请看[策略](/zh/guide/safety)。

## 读懂内置循环

内置的 `agent` 图从 `llm` 开始。
以“读取项目说明，告诉我怎样运行测试”为例，可以沿下图跟踪这一回合。

```mermaid
%% default: agent

%% graph: agent
flowchart LR
  %% start: llm
  llm["llm.complete"] -->|route: agent.after-llm| calls["agent.calls"]
  llm -->|route: agent.after-llm| End
  calls --> gate["agent.gate"]
  gate -->|route: agent.gate| tools["agent.tools"]
  gate -->|route: agent.gate| approval["agent.approval"]
  gate -->|route: agent.gate| reject["agent.reject"]
  approval --> gate
  tools --> llm
  reject --> llm
```

1. `llm.complete` 请求模型回复。如果没有工具调用，可以在 `End` 结束。
2. 如果模型请求 `read_file`，`agent.calls` 会收集本批调用，再由 `agent.gate` 检查。
3. 允许的调用进入 `agent.tools`。需要确认时进入 `agent.approval`，再返回检查。拒绝时进入 `agent.reject`。
4. 模型收到工具结果或拒绝原因后，可以回复用户或继续请求下一批调用。

`task_graph`、`delegate` 等编排工具也经过同一流程。
每个子 Agent 在自己的隐藏会话中使用默认回合图，权限受父级限制。
任务图记录依赖关系和验收状态，[计划文件](/zh/guide/orchestration#plan-模式)则保存交给实现阶段的 Markdown 内容。

## Graph、Policy 与 Executor

| 组件 | 职责 |
| --- | --- |
| 图（Graph） | 节点运行后决定下一步 |
| 策略（Policy） | 给出 `allow`、`confirm` 或 `reject` 的批次决策，并为每次调用生成决策轨迹 |
| 执行器（Executor） | 在运行工具代码前核验一次性的 `ToolAuthorization` |

审批后，`agent.gate` 会重新检查这一批调用。
同意可以解决待确认请求，策略拒绝或用户拒绝依然优先。
从其他节点直接连到 `agent.tools` 无法补上缺失的授权。
用 `/audit <call_id>` 可查看[决策轨迹](/zh/guide/audit)。

## 配置

直接编辑 `~/.comonad/settings.json` 或受信任工作区的 `.comonad/settings.json` 中的 `graph` 键。
它接受 Mermaid **字符串**，在 JSON 中要转义换行符。
设置面板没有回合图编辑器。
要恢复内置循环，请将下列字段合并到选中的设置对象中。

```json
{ "graph": "" }
```

从 Workspace 移除此键会恢复 User 层的值，后者也可能是自定义图。
修改后可用 **Comonad: Show Log** 查看日志。
普通回合解析或编译失败时，Comonad 会记录 `graph error` 并回退到内置图。
插件按名称查询图时，错误会直接返回给调用方。

### Mermaid 语法

Comonad 支持 Mermaid 的一部分语法。
上图的源码包含完整的默认配置和注释指令。

| 写法 | 含义 |
| --- | --- |
| `%% graph: agent` | 给下一个 `flowchart` 命名。同一字符串内的后续图都要命名 |
| `%% default: agent` | 选定回合图。有多张图且没有名为 `agent` 的图时，必须指定默认图 |
| `%% start: llm` | 在 `flowchart` 行后指定起点。若无法找到唯一的无入边节点，则必须显式指定 |
| `llm["llm.complete"]` | 将节点 ID `llm` 映射到已注册的实现 |
| `calls --> gate` | 沿一条无条件边继续 |
| `gate -->\|route: agent.gate\| tools` | 由注册的路由函数在声明的目标中选择 |
| `%% soft pick: Choose a path` | 让模型在 `pick` 标为 `soft: description` 的出边中选择 |

每行写一条边，同一个起点只用一种出边类型。
同一个节点的路由边要使用同一个路由名。
请保留路由函数实际返回的目标 ID，例如内置路由使用的 `calls`、`tools`、`approval` 和 `reject`。
终点写成首字母大写的 `End`。

[回合预算](/zh/reference/settings#策略与工作区)分别限制模型请求次数、工具调用次数、token 数和耗时毫秒数。
图引擎默认还限制最多执行 10,000 个节点，以免自定义图无限循环。

## 节点

| 节点 | 在内置图中的作用 |
| --- | --- |
| `llm.complete` | 请求模型回复 |
| `agent.calls` | 开始一批工具调用 |
| `agent.gate` | 按策略结果选择路由 |
| `agent.approval` | 等待审批决定，再返回检查 |
| `agent.tools` | 执行已获授权的调用 |
| `agent.reject` | 记录拒绝原因并返回模型 |
| `End` | 通过 `agent.after-llm` 结束 |

## 插件

Agent 依赖 `graph` 插件提供的图引擎。
**Settings → Plugins** 会显示这项依赖。
插件可以注入 `graphs`，用 `ctx.graphs.registerNode` 和 `ctx.graphs.registerRoute` 注册实现和路由。
两个方法都会返回清理函数。
通过 `ctx.effect` 注册可以在卸载插件时释放它们。
每个回合只用默认图，其他命名图可通过 `ctx.graphs.get(id)` 查询。

## 下一步

- [编排](/zh/guide/orchestration)介绍任务依赖和验收。
- [设置](/zh/reference/settings#图)说明配置键和作用域。
