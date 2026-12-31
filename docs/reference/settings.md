# Settings

Run **Comonad: Open Settings** in VS Code and check **Scope** before editing.
For the first model, start with [Add a provider](/guide/models#add-a-provider).
For terminal options, see [CLI](/guide/cli).

## Choose the scope

| Scope | Location | Affects |
| --- | --- | --- |
| **User** | `~/.comonad/settings.json` on the workspace host | Defaults for workspaces on this host |
| **Workspace** | `<workspace>/.comonad/settings.json` | The first folder of a trusted workspace |
| **Session** | The current chat record in `sessions/<id>.json` | Overrides for this chat only |

A new settings panel normally selects **Workspace** in a trusted folder and **User** elsewhere.
The workspace layer is read and written only while the workspace is trusted.
In a remote window, the workspace host's home may be on another machine.
**Comonad Local** stores its own providers on the client in `~/.comonad-local/settings.json`.
When a host sets `COMONAD_HOME`, its Comonad library paths start there in place of `~`.

Expand **Compare values** to compare the selected layer and **Next turn**.
A more specific layer wins in the order **User → Workspace → Session**.
For example, if the three layers set Read, Edit and Plan respectively, editing User shows Read while the active chat still uses Plan.
**Inherit** removes the selected override.
In Session, **Clear this chat’s settings overrides…** lists the changes before clearing them and keeps messages and files.
If you switched chats during confirmation, check the new title before retrying.

**Session** supports the following keys on **Agent**, **Policies** and **Models**.

| Group | Keys |
| --- | --- |
| Model and context | `model`, `reasoningEffort`, `contextWindow`, `contextForm`, `compactionHeadroom`, `compactionRetainPercent` |
| Permissions | `mode`, `approval`, `dangerousCommands`, `approvalResponse`, `network`, `sandboxMode`, `permissions`, `denyReadPaths` |
| Execution | `workingDirectory`, `planDirectory`, `commandTimeout`, `commandTimeoutOverride`, `budget` |

Composer controls and the plan card's **Build plan** save choices in Session.
A new chat inherits the file defaults and a fork copies its source chat's overrides.
Use `/model` for one chat and `/model default` for the inherited default.
Shared settings such as providers and display options remain readable in Session.
Switch to **User** or **Workspace** to change them.

### Saving and finding a setting

Use search to reach a control inside a collapsed group.
Each page remembers its scroll position.
Use the arrow keys while the scope selector has focus to change scope.

Model, display and policy selectors save immediately.
The current turn keeps its original policy and the next turn uses the new values.
Changing work mode keeps the model's tool definitions stable.
The provider, MCP, routing, prompt and tool editors have explicit Save buttons.
Before leaving an unsaved editor in the panel, choose **Save and continue**, **Discard changes** or **Keep editing**.
A failed save preserves your draft.
Save again if you edited it during a save, and save before closing or reloading the panel.

### Edit a file directly

Use a JSON object with bare keys in Comonad’s own settings file.
For example, merge these fields into the existing object to set read-only defaults without changing your providers.

```json
{
  "mode": "ro",
  "sandboxMode": "workspace-read",
  "network": false
}
```

Run `/permissions` in the chat to check the next turn.
If a file contains invalid JSON, Comonad reads that layer as empty, logs the error and backs up the malformed file before replacing it.
Check **Comonad: Show Log** and repair the file before saving other changes.

## Model

| Key | Default | Purpose |
| --- | --- | --- |
| `model` | `auto` | Prefer a local choice with credentials, then the first local choice, then the workspace host. Use `local/<provider>[:<model>]` or `remote/<provider>[:<model>]`. Unscoped IDs use the workspace host |
| `providers` | `{}` | Workspace-host providers keyed by instance ID. Each entry needs `base` and `model`. Set an ID to `null` to disable it |
| `modelRoutes` | `{}` | Set a model reference or `auto` per purpose (`compaction`, `softRoute`, `hook`, `dangerReview`). An omitted route uses the chat model |
| `reasoningEffort` | `auto` | Use the provider default, `none` when Off is supported, or an available level. The saved preference survives a model-specific adjustment |
| `contextWindow` | `0` | Override the input window in tokens. Zero uses the model window. Settings and the chat menu both offer window and reasoning controls |

Comonad ships provider presets but no configured provider.
The workspace host merges `providers` by ID, starting with User.
A Workspace entry replaces the entire matching entry in place or appends a new ID.
In **Advanced JSON**, `{}` clears overrides for that layer.
Each layer accepts up to 64 entries.
The key identifies the provider definition unless the entry specifies `provider`.

Use `keyEnv` for environment variable names (`null` clears the list) and `keySource` for the preferred credential source.
Stored keys are scoped to endpoints.
The Workspace key for the same endpoint takes precedence over User, falling back to User if missing.
Legacy `profiles` and their keys are not migrated.
Set paths, headers, options, retry, `fallback` and `timeouts` (`connectMs`, `idleMs`, `progressMs`) on the entry.
Use `wire` to pin a protocol family when catalog-based routing does not fit.
See [Models](/guide/models).

### Where a model's facts come from

For each field, Comonad checks these sources in order.

1. Your `providers.<id>.models.<model>` override.
2. Metadata supplied by the endpoint, such as the window, output limit and supported reasoning levels.
3. The provider definition's built-in fallback table.

A missing field leaves the next source available.
A listing can report reasoning support without replacing the level names in the fallback table.
When the endpoint and fallback disagree, the endpoint wins and Comonad reports the discrepancy in its output channel.
The menu marks inferred levels for unconfirmed models and shows **Off** only when supported.
Changing reasoning options can affect prompt cache reuse depending on the endpoint.

### Provider presets

Choose a preset in **Add provider…**.
The wizard creates the entry when you confirm.
The full table is in [Models](/guide/models#presets).

## Context compaction

| Key | Default | Purpose |
| --- | --- | --- |
| `compactionHeadroom` | `20000` | Summarize before a request if fewer tokens remain than this threshold. Range 0–2,000,000, capped at half the window. Zero disables proactive compaction |
| `compactionRetainPercent` | `10` | Keep this percentage of the window verbatim after summarizing (5–80). Always retain the newest turn |

## Chat display

| Key | Default | Purpose |
| --- | --- | --- |
| `displayForm` | `rendered` | Display the transcript as `rendered`, `token` or `raw` |
| `contextForm` | `rendered` | Choose the form sent back to the model from the same three options |
| `toolCard` | `collapsed` | Tool card starts as `collapsed`, `preview` or `open` |
| `autoCollapseProcess` | `false` | Fold thinking and successful tool calls under **Process** above a completed answer. Calls needing attention and plan cards stay visible |
| `promptFoldLines` | `10` | Lines a long prompt keeps before it folds. **Show more** opens the rest. 3–40 |
| `chatWindow` | `false` | Open the chat in its own floating window |
| `excludeGitignoredFromReferences` | `true` | Leave files and folders matched by the workspace's `.gitignore` out of the `@` picker and folder overview. An explicit `@path` still resolves |
| `excludeComonadFromReferences` | `true` | Leave the workspace's `.comonad` folder out of the `@` picker and folder overview |
| `grepMaxHits` | `1000` | Default maximum matches returned by `grep_files` (50–5,000). A call can pass `max` to override it |

## Notifications

| Key | Default | Purpose |
| --- | --- | --- |
| `questionNotification` | `true` | Show a VS Code notification with an **Open Chat** action when a question waits for an answer and the chat panel is closed. The question stays pending either way |

## Policy and workspace

| Key | Default | Purpose |
| --- | --- | --- |
| `mode` | `sw` | `chat` (Chat), `ro` (Read), `sw` (Edit), `aw` (Execute), `plan` (Plan). An unknown stored mode falls back to `ro` |
| `approval` | `manual` | Unmatched calls use `manual`, `whitelist_accept`, `blacklist_reject`, `universal_accept` or `universal_reject` |
| `dangerousCommands` | `ask` | When policy flags a dangerous command, `ask` requests confirmation, `allow` permits it and `llm_review` asks a separate model before falling back to confirmation |
| `approvalResponse` | `ask` | `ask` requires a response and denies when no surface is available. `never` denies all confirmation requests |
| `network` | `false` | Controls network tools and sandboxed shell networking. Local loopback remains available |
| `sandboxMode` | `workspace-write` | See the five read and write scopes below |
| `denyReadPaths` | `.env`, `**/.env` | Paths the file tools and sandbox refuse to read |
| `scratchCleanup` | `on-open` | Clean stale scratch trees on startup or select `manual` for `/clean` and the Settings button only |
| `scratchRetainDays` | `7` | Days to retain idle scratch trees (0–365). Zero removes every stale tree |
| `workingDirectory` | workspace root | Working directory for file and shell tools |
| `planDirectory` | `.comonad/plans` | Workspace-relative folder for plan files |
| `allowFullAccess` | `true` | Offer the Unrestricted preset |
| `commandTimeout` | `60` | Fallback shell timeout in seconds |
| `commandTimeoutOverride` | `false` | Always use that value and ignore the model's timeout |
| `budget` | `{"turns":0, "tools":0, "tokens":0, "milliseconds":0}` | Independent limits on model requests, tool calls, tokens and elapsed time per root turn. Zero means unlimited |
| `budgetUsd` | `0` | Session cost alert in USD. Zero disables the alert |
| `permissions` | `{"allow":[], "ask":[], "deny":[]}` | User rules evaluated in order of deny, ask, allow before approval policy |

### Sandbox modes

| Value | Read scope | Write scope |
| --- | --- | --- |
| `workspace-read` | Workspace and system runtime | None |
| `read-only` | Any readable path | None |
| `workspace-only` | Workspace and system runtime | Workspace |
| `workspace-write` | Any readable path | Workspace |
| `no-sandbox` | No sandbox path limit | No sandbox path limit |

Other checks still apply, including the tool's capability and explicit denied paths for file tools.
When the editor host has no OS sandbox, only `no-sandbox` is effective.
A read-only shell or a scratch-only test still requires an OS sandbox.
Under `blacklist_reject`, calls with `rw`, `shell_test`, `shell_rw` or `rw_plan` are denied unless an earlier rule decides the call.
See [Safety](/guide/safety) for rules and approvals.

## Graph

| Key | Default | Purpose |
| --- | --- | --- |
| `graph` | shipped `agent` loop | Mermaid source for one or more graphs. Empty uses the shipped graph. Set it in the User or Workspace settings file |

Only the default graph runs a turn.
Plugins can retrieve other named graphs with `ctx.graphs.get(id)`.
See [Graphs](/guide/graphs).

## Orchestrator and subagents

| Key | Default | Purpose |
| --- | --- | --- |
| `subagents` | `{}` | Override the built-in grants for individual roles |
| `subagentBudgetMode` | `inherit` | Use the parent's four limits (`inherit`) or `subagentBudget` tightened by role (`custom`) |
| `subagentBudget` | `{"turns":24, "tools":100, "tokens":0, "milliseconds":0}` | Child budget under `subagentBudgetMode: custom`. A role or task can only tighten each dimension |
| `subagentConcurrency` | `4` | Global cap on active workers and verifiers across chats (1–32) |
| `orchestrationMode` | `model` | `model` dispatches each batch explicitly. `auto` starts ready tasks as dependencies are accepted |
| `backgroundNotifications` | `true` | Allow an idle chat to wake for settled or paused tasks. When off, updates stay in the inbox for the next user turn |

`files` grants tracked file tools and `test` grants `run_shell_test`, subject to the parent's policy.
The built-in `coder`, `tester`, `data-analyst` and `scientist` have both.
`technical-writer` gets only `files` and `math-researcher` gets only `test`.
Other built-in roles and custom roles start read-only.
Explicit entries replace both switches for a role, so an omitted switch is off.

For example, the following settings give `coder` both grants, `tester` only scratch tests and a [custom role](/guide/extend#subagent-roles) file access.

```json
{
  "subagents": {
    "coder": { "files": true, "test": true },
    "tester": { "files": false, "test": true },
    "technical-writer": { "files": true },
    "writer": { "files": true }
  }
}
```

Read-only calls still require a matching capability, an enabled tool and an approval decision that permits the call.
See [Orchestration](/guide/orchestration) for limits, scheduling and verification.

## MCP

| Key | Default | Purpose |
| --- | --- | --- |
| `mcpServers` | `{}` | Map of server ID to `{ command, args, env }` or `{ url, headers }`. Optional fields include `enabled`, `capability`, `writeTools`, `exclude`, `overrides`, `timeoutMs`. See [Extending](/guide/extend#mcp) |

A Workspace `mcpServers` value replaces the **entire** User list, including when it is `{}`.
To start from inherited servers, use **Copy User list to Workspace…**.
Review the draft for environment values and HTTP headers before saving to the workspace file.
**Use User server list** removes the Workspace override.

The form preserves extra fields in **Advanced JSON** when you edit one setting.
Check the fields listed for removal before changing transport.
If a save succeeds but the server fails to start, check **Running servers** and click **Reload** to retry the saved active list.
Reload keeps unsaved edits in the panel.

## Prompts and tools

| Key | Default | Purpose |
| --- | --- | --- |
| `prompts` | Built-in block order | Array of `{id, enabled, prefix}`. Change the static introduction or turn a block off. Unlisted blocks are appended with their default text |
| `toolPrompts` | `[]` | Array of `{name, enabled}`. Unlisted tools follow in alphabetical order. Unavailable plugins keep their saved position and switch |

Use **Settings → Prompts** to inspect the assembled messages and **Tools** to check the tool list.
An enabled tool still passes through the [execution policy](/reference/tools).

## Skills

| Key | Default | Purpose |
| --- | --- | --- |
| `skills` | `true` | Include the skill metadata index in the system prompt when the `skill` tool is available. Disabling the index leaves the tool and explicit skill picks available |
| `instructions` | `true` | Include trusted project instructions (`COMONAD.md`, `AGENTS.md`, `.comonad/instructions.md`) in the prompt |
| `memory` | `true` | Include the agent's `MEMORY.md` in the prompt |

Comonad checks four sources, each with user and project locations.
See [Skills](/guide/skills).

## Checkpoints

| Key | Default | Purpose |
| --- | --- | --- |
| `checkpoints` | `true` | Journal edits made through tracked file tools. Shell writes are outside this journal |

Turning off the `checkpoints` plugin row removes the service and the review commands with it.
See [Checkpoints](/guide/checkpoints).

## Review

| Key | Default | Purpose |
| --- | --- | --- |
| `excludeComonadFromReview` | `true` | Leave files under the workspace's `.comonad` folder out of the pending list, the Review tab and Keep All / Undo All. They stay pending in the journal and come back when this is off. `Comonad: Review Changed File` still opens one explicitly. A custom `planDirectory` outside `.comonad` is not hidden |

## Tokenizers

| Key | Default | Purpose |
| --- | --- | --- |
| `tokenizerDir` | empty | Path to a local checkout containing `src/tokenizers` |

OpenAI-family models use `tiktoken` encodings.
For other supported models, Comonad uses a locally supplied file or caches a published tokenizer on first use when network access permits.
While loading, offline without a cached file or without a matching tokenizer, Comonad estimates from byte length.
Treat the counts in `/context` as estimates in those cases.

## Next

- [Commands](/reference/commands)
- [Tools](/reference/tools)
- [Development](/development)
