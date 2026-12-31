# 决策轨迹

如果某个工具被拒绝，或未经询问就执行了，可以用决策轨迹查看当时生效的规则。
终态事件说明调用有没有进入执行阶段，执行是否成功还要看工具返回的结果。

## 重建一个调用

1. 在 VS Code 聊天中发送 `/audit`，列出最近 20 条终态事件。
   按工具名和时间找到这次调用，复制 **call id**。
2. 把该 ID 填入 `/audit <call_id>` 并发送。
   请使用 Comonad 分配的 ID，它与模型服务商的调用 ID 不同。
   也可以运行 **Comonad: Show Decision Trace**，选择事件后在 Markdown 标签页查看轨迹。
3. 核对会话和回合，先看最后一步的决定，再回看之前的检查。

| 轨迹中的记录 | 优先检查 |
| --- | --- |
| `capability` → `deny` | 工作模式、委派权限、工作目录或宿主可用的沙箱 |
| `network` → `deny` | 网络访问策略 |
| `rules` → `allow`，没有 `approval` 步骤 | 命中的放行规则优先于默认审批策略 |
| `response` → `deny` | 请求遭拒、没有可用的审批方，或设置了 `approvalResponse: never` |
| 出现 `dispatch_started`，随后工具报告失败 | 工具输出与执行环境 |

如果知道挂起调用的 ID，可以用 `/audit <call_id>` 查看已经写入的步骤。
**Terminal: none (suspended or incomplete)** 表示还没有终态事件。
最近记录列表只显示已有终态事件的调用。

## 记录结构

每个节点记录一层检查的决定。
以下示例简写了 ID。

```json
{
  "kind": "node",
  "node_id": "9e0e…",
  "parent_id": null,
  "call_id": "6e0c…",
  "layer": "capability",
  "decision": "allow",
  "matched_rule": "ro",
  "policy_revision": "8f3c1a2b7d4e5f60",
  "reason": "mode sw grants ro",
  "at": 1760000000000
}
```

| 字段 | 含义 |
| --- | --- |
| `node_id` | 节点唯一标识 |
| `parent_id` | 前一个节点，根节点为 `null` |
| `call_id` | Comonad 分配的调用 ID（UUID） |
| `layer` | `capability`、`network`、`rules`、`approval`、`danger-review`、`response`、`sandbox`、`hook` 或 `plugin`。见[安全](/zh/guide/safety) |
| `decision` | `allow`、`ask`、`deny` 或 `no_match` |
| `matched_rule` | 命中的用户规则或策略项；没有则为 `""` |
| `policy_revision` | 本次决定所使用的有效策略版本 |
| `reason` | 简短的原因说明（可选） |

拒绝发生在哪一层，决策链就在哪一层结束。
交给独立模型复核的危险命令会产生 `danger-review` 节点。
若复核直接放行，便无需后续审批响应。

## 终态事件

每次调用最多有一条终态事件。

```json
{
  "kind": "event",
  "event_id": "e0a1…",
  "call_id": "6e0c…",
  "trace_head_id": "b71f…",
  "event": "dispatch_started",
  "timestamp": 1760000000123,
  "session_id": "…",
  "turn": 3,
  "provider_call_id": "call_0",
  "tool_name": "read_file"
}
```

- `denied` 表示调用没有执行。原因写在 `reason` 里，例如规则拒绝、审批未通过、Hook 或插件拦截、整批拒绝或执行前被停止。
- `dispatch_started` 表示进入执行阶段。此时 `trace_head_id` 指向沙箱节点。

手动重建时，先找到 `trace_head_id` 指向的节点，沿 `parent_id` 回溯到值为 `null` 的根节点，再按相反顺序阅读。

## 存储位置

以下路径相对于工作区扩展的全局存储目录，或 CLI 独立使用的状态目录。

| 路径 | 内容 |
| --- | --- |
| `audit/decisions/YYYY-MM-DD.jsonl` | 策略快照（`policy`）、决策节点（`node`）和终态事件（`event`） |
| `audit/YYYY-MM-DD.jsonl` | 消息、工具参数和结果、回合结束等活动。工具记录的 `trace_id` 对应决策日志的 `call_id`。 |

每行是一个 JSON 对象。
即使跨过午夜，调用的决策记录也保留在开始当天的文件中。
同一进程对每个策略版本只写一次快照。
归档时请一并保留包含相关快照的文件，后续日期的节点可能引用较早的快照。

## 策略版本

`policy_revision` 取实际生效的策略快照的 SHA-256 摘要前 16 个十六进制字符。
快照包含工作模式、生效的能力、委派工具列表、网络、审批、危险命令、响应与沙箱策略，以及按生效顺序排列的规则和排序后的禁止读取路径。
即使设置后来发生变化，也可以用快照解释当时的决定。

## 不记录什么

决策记录省略完整提示词、模型回复、工具参数和结果，以及插件内部状态。
`PreToolUse` 的拦截会留下 `hook` 节点，`tools/pre-execute` 的拒绝会留下 `plugin` 节点。
规则、路径、主机名和原因仍可能暴露项目信息。
分享前请检查并遮盖敏感内容，尤其要注意一起附上的活动日志。

## 失败行为

轨迹写入失败时，Comonad 会报告存储问题，当前回合可以继续。
读取时会跳过损坏的 JSON 行，因此仅凭缺少某个步骤无法断定操作从未执行。

## 下一步

- [安全](/zh/guide/safety) —— 轨迹所记录的层
- [设置](/zh/reference/settings) —— 策略快照中的设置值
