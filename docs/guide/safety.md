# Safety

Run `/status` to check the current chat's mode, network access and sandbox before approving a tool.
Open **Comonad: Open Settings → Session → Policies** to change one chat.
Use **Compare values** to see which settings it inherits.

| I want to… | Start with |
| --- | --- |
| Discuss code without running tools | **Chat** mode |
| Inspect only the current workspace | **Read** mode and **Workspace read** on a host with OS isolation |
| Review edits before they run | **Edit** mode, **Manual** approval and **Ask** responses. Check existing allow rules. |
| Describe a change in a plan file | **Plan** mode with a writable sandbox and permission to write the plan |
| Understand why a call was blocked | [Inspect the decision trace](/guide/audit) before changing the policy |

Work mode bounds the tools available.
Approval decides which eligible calls can proceed.
The sandbox bounds their access to files.
A later step cannot reinstate a capability denied earlier.

## How Comonad decides

```mermaid
flowchart TB
  Call["Tool call"] --> Cap{"Capability + network"}
  Cap -->|no| Reject["Reject"]
  Cap -->|yes| Rule{"User rules<br/>deny / ask / allow"}
  Rule -->|deny| Reject
  Rule -->|ask| Response{"Approval response policy"}
  Rule -->|allow| Sandbox["Sandbox mode"]
  Rule -->|no match| Approval{"Tool approval policy"}
  Approval -->|reject| Reject
  Approval -->|"ask, dangerous"| Danger{"Dangerous commands policy"}
  Approval -->|"ask, other"| Response
  Approval -->|run| Sandbox
  Danger -->|ask| Response
  Danger -->|allow| Sandbox
  Danger -->|llm_review| Review["Independent LLM review"]
  Review -->|allowed| Sandbox
  Review -->|declined| Response
  Response -->|deny| Reject
  Response -->|allow| Sandbox
```

| Layer | Setting | Values |
| --- | --- | --- |
| Work mode | `mode` | `chat`, `ro`, `sw`, `aw`, `plan` |
| Network access policy | `network` | `true`, `false` |
| User rules | `permissions` | `deny`, `ask`, `allow` lists |
| Tool approval policy | `approval` | `manual`, `whitelist_accept`, `blacklist_reject`, `universal_accept`, `universal_reject` |
| Dangerous commands | `dangerousCommands` | `ask`, `allow`, `llm_review` |
| Approval response policy | `approvalResponse` | `ask`, `never` |
| Sandbox mode | `sandboxMode` | `workspace-read`, `read-only`, `workspace-only`, `workspace-write`, `no-sandbox` |

**User** settings live in `~/.comonad/settings.json`.
A trusted project's `.comonad/settings.json` can override them.
Session overrides apply to the selected chat.
The CLI adds its own [permission ceiling](/guide/cli), including for resumed sessions.

## 1. Work mode

Choose the smallest set of capabilities that covers the task.

| Mode | Capabilities |
| --- | --- |
| Chat (`chat`) | Conversation without tools |
| Read (`ro`) | Read files, read-only shell |
| Edit (`sw`) | + change files, + test shell (workspace read-only, scratch writable) |
| Execute (`aw`) | + full shell |
| Plan (`plan`) | Read files, read-only shell, reads and writes plan files |

The mode is a hard ceiling: an explicit capability set can only narrow it. A Plan session with an
explicit `rw` still cannot write project files. The mode is a setting; each turn merges the current
setting into the chat's policy.

For a plan in this chat, pick **Plan** in the composer. **View this chat’s policies…** opens
**Settings → Session → Policies**. Check approval, network and sandbox separately. A plan file
needs a sandbox that permits writes and an approval policy or rule that allows `rw_plan`.
Otherwise `write_plan` and `edit_plan` are hidden or refused and the plan stays in the summary.

Command Palette actions such as **Comonad: Select Mode** change the defaults in the files
shown by the picker. Existing chat overrides stay in place.

## 2. Network access policy

With `network: false`, Comonad blocks tools that declare a network requirement and restricts network access for sandboxed commands.
The sandbox retains loopback for local tests and IPC.
Turn network access on only when the task requires it.

This switch does not make a chat offline.
Model requests still reach the selected providers.
VS Code's `run_task` uses the editor's own process outside the OS sandbox.
Review [hooks, MCP and plugins](/architecture/security) separately.

## 3. User rules

In **Settings → Policies → User rules**, enter one rule per line.
A tool name alone matches every call to that tool.
A pattern in parentheses limits the match to a target such as a command, path or URL.
For example, these entries belong in **different** lists.

| List | Example | Effect |
| --- | --- | --- |
| `deny` | `read_file(**/.env)` | Reject reads of files named `.env` |
| `ask` | `run_shell(npm run test:*)` | Confirm the matching command and variants |
| `allow` | `fetch_url(domain:example.com)` | Allow this tool for the domain and its subdomains if network access is already permitted |

Rules are checked in the order `deny` → `ask` → `allow`.
The first matching list decides the call.
A matching `allow` bypasses the tool approval policy, even `universal_reject`.
It still has to pass the capability, network, sandbox and host checks.
Review the whole command before remembering a prefix rule, since later commands can include additional arguments.

## 4. Tool approval policy

| Policy | Runs | Asks | Rejects |
| --- | --- | --- | --- |
| `manual` | – | every call | – |
| `whitelist_accept` | `ro`, `shell_ro`, `ro_plan`, `rw_plan` | everything else | – |
| `blacklist_reject` | everything else | dangerous commands | `rw`, `shell_test`, `shell_rw`, `rw_plan` |
| `universal_accept` | everything | dangerous commands | – |
| `universal_reject` | – | – | every call |

This table applies only to calls with no matching rule.
The whitelist and blacklist contain fixed capability sets.
For `blacklist_reject` and `universal_accept`, [dangerous command settings](#dangerous-commands) can change how the confirmation is handled.
A rejected capability stays rejected.

## 5. Approval response policy

- `ask` sends a confirmation to the chat panel, chat participant or fallback dialog.
  Each responder handles its own chat. An unanswered request is denied.
- `never` denies every confirmation without showing it.

When an approval pauses the turn, review each numbered call and its arguments. **Allow once**
and **Deny** apply to the whole list. Answering in one chat view retires the controls in the other.

When Comonad can propose a rule, expand **Remember a rule for this chat…**. Check the exact rule,
the call numbers it matches and how widely it may match future calls. **Allow and remember in this chat**
allows **all** calls in this request now, even if the saved rule matches only some of them.
Use **View or remove in Policies** or open **Settings → Session → Policies → Allow** to remove the rule.
User and Workspace defaults stay unchanged.

**Stop** kills the foreground shell command with its process tree and withdraws any pending
approval as denied. Background tasks started with `start_shell` keep running. Stop those in the
Tasks view or with `stop_shell`.

## 6. Sandbox mode

File tools check paths directly.
For restricted shell calls, Comonad uses `sandbox-exec` on macOS and `bwrap` on Linux.
The following limits are subject to OS permissions, denied paths and any narrower restrictions on the tool.

| Mode | Name | Reads | Writes |
| --- | --- | --- | --- |
| `workspace-read` | Workspace read | Workspace and system runtime | None |
| `read-only` | Read only | Anywhere | None |
| `workspace-only` | Workspace only | Workspace and system runtime | Workspace |
| `workspace-write` | Workspace write | Anywhere | Workspace |
| `no-sandbox` | No sandbox | Anywhere | Anywhere |

**Workspace write** allows reads outside the workspace.
Choose **Workspace only** for an edit that also needs a workspace read boundary.
A read-only shell cannot write even in a writable mode.
A test shell requires a writable mode and can write only to its scratch tree.

With **No sandbox** and network on, an ordinary writable shell runs without a sandbox wrapper.
The child environment omits `COMONAD_SANDBOX_ACTIVE`.
With network off, Comonad refuses this shell because it cannot impose that limit.
Read-only and test shells and `git_diff` still require OS isolation.
VS Code's `run_task` is a separate unsandboxed tool and requires **No sandbox**.

### No OS sandbox

Use `/status` or the chat footer to check the workspace host.
On Windows or a host with no supported wrapper, VS Code uses **No sandbox** even if the file specifies a confined mode.
Only **No sandbox** can be selected.
The editor still applies file-tool path checks, but a writable shell with network on can run with your user permissions.
Read-only and test shells are unavailable.

The CLI keeps its file restrictions and disables shell tools and Git inspection without usable isolation.
A missing sandbox does not broaden a CLI grant.
See [Security and trust](/architecture/security).

### Workspace boundary details

- A workspace-write shell and the test shell use `<scratch>/tmp` for `TMPDIR`.
  The test shell redirects `TMP`, `TEMP`, `HOME`, `XDG_CACHE_HOME` and `PYTHONPYCACHEPREFIX` into its private tree under `$COMONAD_SCRATCH`.
  Linux also provides a private `/tmp` through Bubblewrap.
- On macOS, a nested Comonad asks the host's capability broker for a narrower sandbox.
  A request wider than the outer sandbox fails with `BrokerCapabilityDenied`.
- File tools resolve symlinks before checking containment, reject denied paths and protect `.git` from writes.
  `denyReadPaths` defaults to `.env` and `**/.env`.
  Unconfined commands can bypass these file-tool checks.
- Shells, hooks and MCP servers inherit a limited environment of system paths, user, locale and temporary directory settings, even without isolation.
  A command hook or MCP server can add literal values in its own `env`.
  Keep secrets out of project files.
  Trusted in-process plugins can access the host environment.

## Orchestrator and subagents

The main chat records the task graph, delegates work and combines the results.
Workers cannot delegate further or manage the parent's graph.
The effective policy of a child can only narrow the parent's permissions.

| Policy | Child limit |
| --- | --- |
| Capabilities | Intersection of parent, role and task permissions, limited to `ro`, `ro_plan`, `shell_ro`, `rw` and `shell_test` |
| Network | Requires parent and role permission. A task can disable network access. |
| User rules | Inherited restrictions apply in order `deny` → `ask` → `allow` |
| Tool approval | Inherited from the parent |
| Dangerous commands | Fixed at `ask` |
| Approval response | Fixed at `never`, so requests for confirmation are denied |
| Sandbox | Most restrictive combination of parent and delegation limits |

### Why a delegated edit can fail

A child cannot ask you for write approval.
A write needs a matching `allow` rule or an approval policy that already permits it, such as `universal_accept`.
Without a matching rule, `blacklist_reject` rejects `rw` and both `manual` and `whitelist_accept` ask.
Keep edits that require confirmation in the parent chat.

The grant `files` covers tracked file tools and `test` grants `run_shell_test`.
Children can read plans with `ro_plan` but cannot call `write_plan` or `edit_plan`.
A parent in **Read** mode prevents child writes.
A parent in **Plan** can delegate read-only research.
It refuses new or revised tasks that need `rw` or command acceptance.
**Build plan** archives the research graph and starts implementation with the plan file and a fresh graph.

### Acceptance and parallel work

A write task needs at least one `review` or `command` acceptance criterion.
Comonad selects the built-in `reviewer` or `tester` for these checks.
A project role file cannot replace that verifier, and the model cannot mark its own work accepted.

The [parent chat's journal](/guide/checkpoints) covers tracked writes from child tasks.
Writes to the same path are serialized.
Tasks can write different files in parallel.
Treat mailbox messages as untrusted input.

**Stop** in chat interrupts the current turn.
Delegated work continues unless you stop the task in the task graph.
A stopped task can be resumed, while `task_cancel` discards it.
See [Orchestration](/guide/orchestration) for role defaults, verification and limits.

## Command timeout

Foreground shell calls take an optional model-chosen `timeout` in seconds, clamped to 1–300.
`commandTimeout` defaults to 60 seconds, and **Always use the command timeout**
(`commandTimeoutOverride`) replaces the model's choice with that fixed value. `start_shell`
tasks have no timeout.

## Dangerous commands

Comonad recognizes patterns such as `sudo` and forced Git pushes.
Under `universal_accept` or for a non-blacklisted capability under `blacklist_reject`, `dangerousCommands` determines the next step.

| Value | Effect |
| --- | --- |
| `ask` (default) | Request approval |
| `allow` | Proceed without that confirmation |
| `llm_review` | A separate model can approve the command. If it declines, times out, fails or returns malformed output, request approval. |

The reviewer receives the command, working directory, mode, sandbox and reason for the warning.
The conversation is omitted.
`modelRoutes.dangerReview` selects the reviewer and defaults to the chat model.
With `approvalResponse: never`, a request for approval ends in denial.

Existing user rules take precedence.
`manual`, `whitelist_accept` and `universal_reject` keep their normal behavior.
In particular, the whitelist automatically permits whitelisted capabilities even when the command matches a dangerous pattern.
Use a targeted `deny` or `ask` rule if you want to stop a particular command.

A deletion of the session's own work can avoid the extra deletion warning.
Ownership includes tracked files the session created, subtrees it created and the private scratch tree.
A glob needs a fixed prefix under an owned directory.
Ordinary approvals and sandbox checks still apply.

## Presets

Run **Comonad: Select Preset** to change five defaults at once.
All presets set `approvalResponse` to `ask`.
The picker shows the affected files and preserves existing chat overrides.
Select **Plan** separately as a work mode.
`allowFullAccess: false` hides **Unrestricted**.

| Preset | Work mode | Tool approval | Network | Sandbox mode |
| --- | --- | --- | --- | --- |
| Ask | `sw` | `manual` | off | `workspace-write` |
| Auto | `aw` | `universal_accept` | off | `workspace-write` |
| Read only | `ro` | `whitelist_accept` | off | `read-only` |
| Unrestricted | `aw` | `universal_accept` | on | `no-sandbox` |

**Unrestricted** permits an unconfined writable shell and network access. Review the effective settings before you use it.

## Decision trace

Comonad attempts to record each policy decision, with one node per layer reached,
plus a terminal event when the call is denied or enters dispatch. `/audit <call_id>` reconstructs
the path from the terminal back to the root, with the policy revision and snapshot. See
[Decision trace](/guide/audit).

## Workspace Trust

Project plugins, hooks and instruction files are not loaded in untrusted workspaces. Tool calls still
follow the configured approval policy and OS sandbox.

## Next

- [Checkpoints and review](/guide/checkpoints) — what happens to files the agent writes
- [Settings](/reference/settings) — every safety-related setting
- [Architecture](/architecture/overview) — where runtime checks happen
