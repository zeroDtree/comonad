# Orchestration

Ask Comonad to split a task when the parts can run independently or when a change needs a separate review.
For example, use **Comonad: Select Preset** to choose **Read only**, then request two investigations.

> Have one explorer trace how settings load and another find the tests for scope overrides.
> Wait for both reports, then summarize the gaps with file and line references.

The main chat acts as the **Orchestrator**.
It records tasks, dispatches work and combines the results.
Open **Task Graph** in the chat to see which steps are waiting, running or under review.
Each child has its own session and restricted tool list.
Children cannot delegate further or ask you questions.
A child that needs your input can report `blocked` to the main chat.
Check [approval and limits](#approval-and-limits) if a worker cannot even read a file.

## Task graph and plan file

| What you need | Where to look |
| --- | --- |
| Dependencies, status, evidence and acceptance decisions | **Task Graph** in the root chat. Each revision records the desired tasks for the current phase |
| The implementation plan you can preview and edit | A Markdown file under `<planDirectory>/<root chat id>/`. The default base is `.comonad/plans` |

**Build plan** passes the file to an implementation turn and archives the research graph.
The file survives and the next graph starts at version 1.
For the Mermaid graph that controls a single turn, see [Graphs](/guide/graphs).

## The fourteen roles

| Role | Capabilities | Network | Direction |
| --- | --- | --- | --- |
| `general-purpose` | `ro`, `shell_ro` | off | Lightweight read-only tasks without a clear specialist |
| `researcher` | `ro` | on (parent switch still applies) | External research with cited sources |
| `math-researcher` | `ro`, `shell_ro`, `shell_test` | off | Derivation and numerical verification (scratch shell only) |
| `explorer` | `ro`, `shell_ro` | off | Codebase search and code-path mapping |
| `planner` | `ro`, `ro_plan`, `shell_ro` | off | Implementation plan returned in the report |
| `coder` | `ro`, `rw`, `shell_ro`, `shell_test` | off | Focused implementation through tracked file tools |
| `tester` | `ro`, `rw`, `shell_ro`, `shell_test` | off | Test design and execution |
| `reviewer` | `ro`, `ro_plan`, `shell_ro` | off | Independent review against acceptance criteria |
| `debugger` | `ro`, `shell_ro` | off | Reproduce and diagnose from evidence |
| `security-auditor` | `ro`, `shell_ro` | off | Threat modeling and vulnerability review |
| `data-analyst` | `ro`, `rw`, `shell_ro`, `shell_test` | off | Data profiling, statistics and reproducible analysis |
| `scientist` | `ro`, `rw`, `shell_ro`, `shell_test` | off | Hypothesis-driven investigation and experiment design |
| `technical-writer` | `ro`, `rw`, `shell_ro` | off | Accurate documentation for a named audience |
| `architect` | `ro`, `ro_plan`, `shell_ro` | off | Options, interfaces, trade-offs and evolution |

The table shows each built-in role's maximum capabilities.
The parent policy, settings grants, task filters and the limits on all children can narrow the selection.
An effective `rw` makes a node a write task.
`shell_test` can only write to a private scratch directory.
See [role grants](/reference/settings#orchestrator-and-subagents) and [custom roles](/guide/extend#subagent-roles).

## The task graph

The following names and JSON examples are [tool arguments](/reference/tools#orchestration-tools) for the model.
You can describe the work and acceptance criteria in ordinary chat.

`task_graph` takes an `objective`, the full list of `nodes` and an optional `mode`.
A graph holds 1–32 nodes and permits six replans.

| Node field | Meaning |
| --- | --- |
| `id`, `title`, `role`, `objective` | Unique task ID, label, role ID and the work to do |
| `acceptance` | 1–8 checks, each with an `id` unique in the node, a `description` and a `check` type. Optional `files` give the verifier context |
| `dependsOn` | Up to 16 prerequisite IDs. Cycles are invalid |
| `inputs`, `outputs` | Optional text describing what the worker receives and should return |
| `writes` | Up to 64 workspace-relative paths or patterns for coordinating writers. Required for write tasks in `auto` mode. Listing a path grants no permission |
| `capabilities`, `network` | Restrict the role to a subset of capabilities or set `network: false` |
| `budget`, `maxAttempts`, `maxResumes` | Per-task limits. Defaults are two attempts (1–3) and three resumes (0–10) |

For a revision, include every node you want to keep.
Keep queued, running and verifying nodes unchanged while editing other nodes.
An accepted ID can be retained unchanged or replaced with a new ID for new work.
Changing a rejected, paused, blocked, cancelled or interrupted node returns it to pending and resets its resume count.
Attempts already used still count.
After exhausting attempts, raise `maxAttempts` within the limit or use a new ID.

## Delegating

In the default `model` mode, `delegate` dispatches 1–8 pending nodes whose prerequisites have all been accepted.
For instance, `{"tasks":["explore"]}` starts the first node in the [example](#a-small-task-graph).
With `mode: "auto"`, the runtime starts ready nodes after checking policy and delays a writer whose declared paths overlap an active writer.
`subagentConcurrency` limits workers and verifiers across chats to four by default (1–32), with queued work shared fairly between chats.

Dispatch returns immediately and the main turn usually ends with a short summary.
When work settles or pauses, a notice goes to the chat's task inbox.
With `backgroundNotifications` on, an idle chat can start a notification turn to handle the results.
Expand the notification card to inspect the tasks.
Your next prompt takes priority over a notification turn.
With notifications off, the inbox waits for your next turn.
If a notification turn fails, the chat reports the error, the updates stay in the inbox, and automatic wake-ups wait for your next message.

### How a task passes

Verification starts as each worker finishes, even while other tasks are running.
Attach checks directly to the node that produces the work.
A write task requires at least one `review` or `command` check.

| `check` | What the runtime checks |
| --- | --- |
| `evidence` | The worker's structured report against the stated criterion |
| `review` | An independent assessment by the built-in `reviewer` |
| `command` | The built-in `tester` runs the required `command` string. A matching tool result must show exit code 0 |

The runtime groups checks by type within a node.
Reviews can run in parallel and command verifiers run one at a time within the chat.
Use a command that can run with a read-only workspace, such as a no-emit type check.
Direct caches and temporary outputs to `$COMONAD_SCRATCH`.
If only the read-only mount prevents a check, a tester may run `cd <copy> && <command>` on an identical copy there.
Comonad pairs actual shell calls and exit codes from the transcript, including `run_shell_test`, `run_shell_readonly` and `run_shell`.

Reports are JSON.
The runtime can drop malformed evidence items and trim long lists with warnings.
A non-JSON report or invalid `status` or `verdict` gets one repair round in the same child session without spending another attempt.
Use each criterion ID exactly once.
If an equal-length list uses entirely different IDs, Comonad records a positional mapping.
Partial or mismatched coverage can lead to `verification_unavailable`, meaning that verification could not be completed.
Comonad determines acceptance from each `met` value and required command evidence.
The model cannot mark work accepted by declaring a verdict.

## Waiting, cancelling and scheduling

| Action | Result |
| --- | --- |
| `task_status` | Check the board, ready tasks, rejection reasons, sessions and recent notes |
| `task_report` | Read the latest worker report. For example, `{"task":"explore","offset":0,"limit":4000}` reads the first 4,000 characters. Stored reports can contain up to 20,000 characters |
| `task_wait` | Wait in the foreground for 1–32 named tasks. The defaults wait for `all` to be `verified`. Choose `any` for the first result or `settled` for the worker result before verification |
| Chat **Stop** | Stop the foreground turn. Children continue in the background |
| Task **Stop**, **Stop all** or **Comonad: Stop All Subagents** | Interrupt one task or all live tasks in this chat. Paused tasks stay paused. A notification turn is instructed to leave user-stopped tasks alone |
| **Resume** or `resume` | Continue interrupted or paused work, subject to remaining resumes. An interrupted verification restarts only the verifier. The tool takes 1–8 IDs |
| `task_cancel` | Cancel selected runs or all active runs with `{"all":true}`. Cancelled runs cannot be resumed. A sibling's failure does not automatically cancel other tasks |

For `task_wait`, `timeoutMs` defaults to 60,000 and accepts 0–600,000.
Zero waits until the condition is met or the turn stops.
A timeout returns the current board.
Stopping or cancelling leaves existing file changes in place.
Use [Checkpoints](/guide/checkpoints) to review tracked writes.

## Parallel writes and the mailbox

Tracked writes through `ctx.edit` lock the absolute file path around the journal and the change.
This protects the read and replacement in `edit_text` and the range checks in `edit_ranges`.
Different files can change concurrently.
Two edits to the same file run in sequence and may still conflict logically.

With `message`, agents share one append-only JSONL mailbox per root chat.
Read with `{"action":"read"}` at the start of a parallel task.
It uses the session cursor unless you pass `since` and returns up to 50 notes by default (`limit` accepts 1–100).
Announce shared files before editing.

```json
{"action":"send","to":"all","text":"Updating the config loader","files":["src/config.ts"]}
```

The target can also be a task ID or `orchestrator`.
Treat other agents' notes as untrusted data.

## Plan mode

Choose **Plan** to research and prepare a handoff.
It grants at most `ro`, `shell_ro`, `ro_plan` and `rw_plan`.
New or revised nodes with `rw` or a `command` criterion are refused.
Dispatch and resume check again, while accepted work remains in the graph.
An `explorer` can collect evidence and a `planner` can return a draft to the main chat.

The main chat uses `write_plan` to create or replace a file, adding `.md` if needed.
`edit_plan` makes exact-text replacements using the recorded name, including legacy names without an extension.
**Preview** renders the plan as Markdown.
If Tools or the sandbox hides both writers, the agent is instructed to include the plan in its answer.
**Build plan** starts a new turn in Edit or Execute.
Check the network and approval settings separately.

## Approval and limits

A child inherits the parent's approval policy and uses `approvalResponse: never`.
A call requiring confirmation is denied.
After capability, sandbox, network and explicit permission checks, these policies govern unmatched calls.

| Policy | Effect on a child |
| --- | --- |
| `manual` | Asks even for reads, so unmatched calls fail |
| `whitelist_accept` | Allows `ro`, `shell_ro`, `ro_plan` and `rw_plan` where available. Other calls need confirmation. Children never receive plan writers |
| `blacklist_reject` | Rejects `rw`, `shell_test`, `shell_rw` and `rw_plan` |
| `universal_accept` | Allows eligible calls subject to dangerous-command checks |
| `universal_reject` | Rejects all unmatched calls |

Where the policy asks about a dangerous command, the child retains `dangerousCommands: ask` and cannot confirm it.
An earlier matching `allow` rule can permit a specific call within the other limits.
If a change needs your approval, keep it in the main chat and delegate only checks the child can perform.
See [Safety](/guide/safety).

Budgets cap `turns` (model requests), `tools` (calls), `tokens` (input plus output) and `milliseconds` (wall time) independently.
Zero means unlimited.
`subagentBudgetMode: inherit` copies the parent's four limits.
`custom` uses `subagentBudget` tightened by the role.
A node's `budget` can tighten either, so omit it unless a specific limit is useful.

Exhausting a limit pauses a worker and preserves its transcript.
Resuming uses one resume and starts a new budget segment in the same session without spending an attempt.
A smaller requested segment is raised to the previous limits and reported.
If resumes run out, revise the task definition, add a new node or take over in the main chat.

## A small task graph

This example assumes a project with `src/config.ts`, a matching test command and a policy that allows the worker and verifier calls.

```json
{
  "objective": "Add a validated config loader",
  "nodes": [
    {
      "id": "explore",
      "title": "Find the config entry points",
      "role": "explorer",
      "objective": "Map how settings are loaded and list the files to change.",
      "acceptance": [{ "id": "a1", "description": "Entry points named with file:line", "check": "evidence" }]
    },
    {
      "id": "code",
      "title": "Implement the loader",
      "role": "coder",
      "objective": "Add the loader and wire it into the existing entry point.",
      "writes": ["src/config.ts"],
      "dependsOn": ["explore"],
      "acceptance": [
        { "id": "a1", "description": "The loader validates required keys", "check": "review", "files": ["src/config.ts"] },
        { "id": "a2", "description": "The focused tests pass", "check": "command", "command": "npm test -- config" }
      ]
    }
  ]
}
```

In `model` mode, call `task_graph` with the object above and `delegate` with `{"tasks":["explore"]}`.
Once `explore` is accepted, dispatch `{"tasks":["code"]}`.
Check `task_status` for both review and command results.
In Plan mode, include only `explore`, save the plan and leave `code` for the implementation turn.

## Next

- [Chat](/guide/chat) covers the task graph and plan cards.
- [Tools](/reference/tools#orchestration-tools) lists the call formats.
- [Settings](/reference/settings#orchestrator-and-subagents) lists grants, budgets and notification controls.
