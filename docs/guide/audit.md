# Decision trace

Use a decision trace to find out why a tool ran without asking or why Comonad refused it.
The final event tells you whether the call entered dispatch.
Check the tool result separately to learn whether it succeeded.

## Reconstructing a call

1. Send `/audit` in VS Code chat to list the 20 most recent terminal events.
   Match the tool name and time, then copy its **call id**.
2. Send `/audit <call_id>` with Comonad's ID, which differs from the model provider's call ID.
   Alternatively, run **Comonad: Show Decision Trace** and choose an event to open a Markdown tab.
3. Check the session and turn, then read the last decision and the earlier steps.

| Trace | Where to look |
| --- | --- |
| `capability` → `deny` | Work mode, delegated permissions, working directory or available sandbox |
| `network` → `deny` | Network access policy |
| `rules` → `allow` with no `approval` step | A matching allow rule took priority over the default approval policy |
| `response` → `deny` | A rejected request, unavailable approver or `approvalResponse: never` |
| `dispatch_started` followed by a failed tool result | Tool output and execution environment |

If you already know a suspended call's ID, `/audit <call_id>` can show its partial path.
**Terminal: none (suspended or incomplete)** means the trace has no final event yet.
The recent list shows only calls with terminal events.

## The record

A node records one layer's decision.
IDs in these examples are abbreviated.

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

| Field | Meaning |
| --- | --- |
| `node_id` | Unique node id |
| `parent_id` | The previous node, or `null` at the root |
| `call_id` | Comonad’s UUID for the call |
| `layer` | `capability`, `network`, `rules`, `approval`, `danger-review`, `response`, `sandbox`, `hook` or `plugin`. See [Safety](/guide/safety) |
| `decision` | `allow`, `ask`, `deny` or `no_match` |
| `matched_rule` | The matching user rule or policy entry, or `""` |
| `policy_revision` | Identifier of the effective policy snapshot |
| `reason` | An optional explanation |

A denial ends the chain at the layer that made the decision.
A dangerous command reviewed by a separate model has a `danger-review` node.
If the reviewer approves, there is no further approval response.

## Terminal events

Comonad writes at most one terminal event per call.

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

- `denied` means the call did not run. Read `reason` for the cause, such as a rule, an approval denial, a hook or plugin refusal, a rejected batch or a stop before dispatch.
- `dispatch_started` means execution began. Its `trace_head_id` points to the sandbox node.

To reconstruct the chain manually, find the node with the recorded `trace_head_id`, follow `parent_id` until it is `null`, then read the nodes in reverse order.

## Where the records live

Paths are relative to the workspace extension's global storage or the CLI's separate state directory.

| Path | Contents |
| --- | --- |
| `audit/decisions/YYYY-MM-DD.jsonl` | Policy snapshots (`policy`), decision nodes (`node`) and terminal events (`event`) |
| `audit/YYYY-MM-DD.jsonl` | Activity including messages, tool arguments, results and turn endings. Tool records use `trace_id` to refer to the decision log's `call_id`. |

Each line is one JSON object.
A call's decision records stay with its start date even when it ends after midnight.
Comonad writes a policy snapshot once per revision per process.
When archiving logs, keep the file containing the policy too.
A later day's nodes may refer to an earlier day's snapshot.

## Policy revision

`policy_revision` contains the first 16 hex characters of the effective policy snapshot's SHA-256 digest.
The snapshot includes work mode, effective capabilities, any delegated tool list, network, approval, dangerous-command, response and sandbox policies, parsed rules in order and sorted denied paths.
Use that snapshot to understand an old decision after settings change.

## What is not recorded

Decision records omit complete prompts, replies, tool arguments, tool output and plugin-internal state.
A refusal by `PreToolUse` appears as a `hook` node, and a refusal by `tools/pre-execute` as a `plugin` node.
Rules, paths, hostnames and reasons can still identify a project.
Inspect and redact traces before sharing them, especially when including activity logs.

## Failure behaviour

Trace recording is best effort.
A storage error is logged without failing the turn.
The reader skips damaged JSON lines, so a missing step alone cannot prove that an operation never ran.

## Next

- [Safety](/guide/safety) — the layers the trace records
- [Settings](/reference/settings) — the policy values a revision names
