# Tools

Open **Comonad: Open Settings → Tools** to enable, disable or reorder registered tools.
A model may receive the same tool definitions across mode changes so the provider can reuse its prompt cache.
The execution gate checks each requested call against the turn's capabilities, network access, workspace, sandbox and approval policy.
For example, Chat mode can send tool definitions but cannot run tools.

If a call fails, check `/permissions` for the next turn and `/audit <call_id>` for the call that already ran or was refused.
See [Safety](/guide/safety) for the order of checks and [CLI](/guide/cli) for additional terminal restrictions.

## Catalog

The final column lists the capability a tool requires.
A capability sets the upper bound on what can run.
The host, the current generation and a delegated task can narrow it further.

| Purpose | Tool names | Capability |
| --- | --- | --- |
| Inspect the workspace | `list_dir`, `find_files`, `read_file`, `grep_files`, `git_diff` | `ro` |
| Change files | `write_file`, `edit_text` | `rw` |
| Inspect symbols and diagnostics in VS Code | `find_symbols`, `get_diagnostics` | `ro` |
| Apply ranges in VS Code | `edit_ranges` | `rw` |
| Launch a VS Code task | `run_task` | `shell_rw` and `no-sandbox` |
| Run commands | `run_shell_readonly`, `run_shell_test`, `run_shell` | `shell_ro`, `shell_test`, `shell_rw` respectively |
| Manage background commands | `start_shell`, `stop_shell` / `shell_output` | `shell_rw` / `ro` |
| Read a plan in Plan mode | `list_plans`, `read_plan` | `ro_plan` |
| Write a plan in Plan mode | `write_plan`, `edit_plan` | `rw_plan` |
| Track a task or ask a question | `todo_write`, `ask_user` | `ro` |
| Load skills or read and append memory | `skill`, `memory` | `ro` |
| Calculate | `calculate`, `describe_numbers`, `percentile`, `convert_units` | `ro` |
| Access the web | `fetch_url`, `web_search` | `ro` and network on |
| Coordinate work | `task_graph`, `delegate`, `task_wait`, `task_status`, `task_report`, `task_cancel`, `resume`, `message` | `ro`, subject to role restrictions |
| Call an MCP server | `server__tool` | Set per server or tool |

### Files and search

The examples below show tool arguments, which the model supplies when you ask it to work with a file.

| Request | Tool and example arguments |
| --- | --- |
| Find test files by name | `find_files` with `{"glob":"**/*.test.ts","max":30}`. The default is 200 files, up to 400 |
| Search file content | `grep_files` with `{"pattern":"export +class","path":"src","max":50}`. The regular expression is case-insensitive |
| Read a text window | `read_file` with `{"path":"src/main.ts","startLine":40,"lines":25}`. The first line is 1 |
| Read PDF pages | `read_file` with `{"path":"manual.pdf","pages":"1-5"}`. Install **PDF documents** under **Settings → Plugins** for page-marked text. Scans require a text layer |
| Read an image | `read_file` with `{"path":"chart.png"}`. PNG, JPEG, WebP and GIF are attached as images, up to 4 MiB each |

Directory searches skip ignored directories such as `node_modules`, `.git` and build output, plus paths matched by `.gitignore`.
`grep_files` reports skipped binary files and files larger than 1,000,000 bytes.
Its default hit limit comes from `grepMaxHits` (1,000).
The call's `max` can override it from 1 to 5,000.
If you see `[...truncated at N hits]`, narrow the directory or pattern.

### Chat controls

`todo_write` replaces the session list with items marked `pending`, `in_progress` or `completed`.
At most one item can be in progress.
Choose **New list** in the chat footer or pass an empty `items` array to clear the list while keeping the session.
The reset survives a reload.

`ask_user` displays an inline question with buttons or checkboxes and a free-text field.
For a multi-select question you can submit typed text alongside the checked options.
A question sent to a closed panel waits for you to reopen it.
`questionNotification` controls the **Open Chat** notification.
The `@comonad` participant uses VS Code's picker or input box.

## Orchestration tools

Only the root agent can use the seven task management tools.
`message` provides a shared mailbox for coordination with children.

| Goal | Tool | Example arguments |
| --- | --- | --- |
| Define or revise work | `task_graph` | [Complete example](/guide/orchestration#a-small-task-graph) |
| Dispatch a ready task | `delegate` | `{"tasks":["explore"]}` |
| Inspect the board | `task_status` | `{}` |
| Read a worker report | `task_report` | `{"task":"explore","offset":0,"limit":4000}` |
| Wait for verification | `task_wait` | `{"tasks":["explore"],"until":"verified","timeoutMs":60000}` |
| Cancel a run | `task_cancel` | `{"tasks":["explore"]}` |
| Continue interrupted work | `resume` | `{"tasks":["explore"]}` |

`delegate` and `resume` return immediately.
The chat's **Stop** ends the foreground turn and leaves background work running.
The **Stop** button on a task interrupts that task so it can resume.
`task_cancel` cancels the selected run.
See [Orchestration](/guide/orchestration) for task state, verification and the limits inherited by children.

## Skills

With `{}`, `skill` lists the skills the model can load.
`{"query":"pdf"}` searches names and descriptions for a case-insensitive substring and returns up to 20 matches.
`{"name":"comonad:demo"}` loads the instructions, root path, SHA-256 and a manifest of relative paths and sizes.
Use `read_file` for resource contents under the usual path checks.

A bare name must be unique.
The tool reports missing, invalid, ambiguous or model-disabled skills.
A successful load writes an audit entry with `kind: "skill"` and `via: "tool"`.
To invoke a skill yourself, select it in the [skill picker](/guide/skills#running-a-skill).
The skill's `allowed-tools` field grants no permissions.

## Shell tools

| Tool | Where it may write |
| --- | --- |
| `run_shell_readonly` | Nowhere. Requires an OS sandbox |
| `run_shell_test` | Only the private scratch directory. Requires an OS sandbox and a sandbox mode that permits writes |
| `run_shell`, `start_shell` | Follow the sandbox mode. Both `workspace-only` and `workspace-write` confine writes to the workspace. In `no-sandbox` the command runs unconfined and requires network access to be enabled |
| `run_task` | VS Code starts the task outside Comonad's sandbox. Only `no-sandbox` allows this tool |

For tests, `COMONAD_SCRATCH` names a private directory and `TMPDIR`, `HOME` and `XDG_CACHE_HOME` point inside it.
Use that location for build output and caches.
Parallel children have separate scratch directories.
A nested Comonad requests shell access through the outer host's broker.
A wider request fails with `BrokerCapabilityDenied` and a missing broker with `NestedSandboxUnsupported`.

Foreground shell calls accept a model-requested `timeout` of 1–300 seconds.
The fallback is `commandTimeout` (60 seconds).
With `commandTimeoutOverride` on, the configured timeout always wins and can exceed 300 seconds.
See [Settings](/reference/settings#policy-and-workspace).

## Background tasks

`start_shell` has no timeout.
Read output with `shell_output` and stop the process with `stop_shell` or the **Tasks** view in VS Code.
The view shows an output preview.
Stopping the foreground turn leaves these processes running.

## MCP

Configure `mcpServers` under [Settings → MCP](/reference/settings#mcp).
A tool override takes precedence over `writeTools`, which classifies the named tools as `rw`.
Other tools use the server's `capability`, defaulting to `ro`.
HTTP tools require network by default.
Use `exclude` to omit tools.
See [Extending](/guide/extend#mcp) for transport and trust considerations.

## Next

- [Commands](/reference/commands) lists actions you can run yourself.
- [Checkpoints](/guide/checkpoints) explains which file changes can be undone.
