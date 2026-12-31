# Commands

Use the VS Code Command Palette to open a view or change an editor setting.
Type a slash command in the Comonad composer to act on the current chat.
For terminal commands such as `comonad chat`, see the [CLI guide](/guide/cli).

## VS Code shortcuts

| Command Palette title | macOS | Windows / Linux | When it applies |
| --- | --- | --- | --- |
| **Comonad: Open Chat** | `Cmd+Alt+C` | `Ctrl+Alt+C` | Open or reveal chat |
| **Comonad: New Session** | `Cmd+N` | `Ctrl+Alt+N` | With focus in Comonad |
| **Comonad: Add Selection to Chat** | `Cmd+L` | `Ctrl+L` | With editor text selected and the Comonad chat context active |
| **Comonad: Stop** | `Cmd+Alt+.` | `Ctrl+Alt+.` | Stop the foreground turn |
| **Comonad: Review Changes** | `Cmd+Alt+D` | `Ctrl+Alt+D` | When checkpoints are available |

Search for **Comonad: Recent Chats** to find another conversation.
Use **Comonad: Configure Model Provider** for initial setup and **Comonad: Open Settings** to change defaults.
In a remote window, **Comonad: Open Local Model Settings** opens the provider editor on your computer.

## Other VS Code actions

Search the Command Palette by title.
Some actions need a selected item in the corresponding view or an active plugin.
The table omits the **Comonad:** prefix except for the Git and Skills groups.

| Goal | Command titles |
| --- | --- |
| Open a separate chat window | **Open Chat in a New Window** |
| Manage sessions | **Open Session**, **Fork Session**, **Rename Session**, **Export Session**, **Select Messages to Delete**, **Delete Session** |
| Work with selected code | **Explain Selection**, **Fix or Improve Selection** |
| Pick a model or reconnect the client | **Select Model**, **Reconnect Local Model Host** |
| Change execution settings | **Select Preset**, **Select Mode**, **Select Working Directory**, **Select Sandbox Mode**, **Toggle Network** |
| Change how calls are approved | **Select Tool Approval Policy**, **Select Approval Response Policy** |
| Continue a paused turn or stop workers | **Resume Suspended Turn**, **Stop All Subagents** |
| Inspect a background shell command | **Show Task Output**, **Stop Task** |
| Review tracked edits | **Open Change Diff**, **Review Changed File**, **Keep All Changes**, **Undo All Changes** |
| Diagnose problems | **Show Decision Trace**, **Show Log**, **Reload MCP Servers** |
| **Comonad Skills:** | **Open SKILL.md**, **Reveal in File Explorer**, **Copy Skill Mention**, **Refresh** |
| **Comonad Git:** | **Open Diff**, **Open File**, **Stage**, **Unstage**, **Discard Changes**, **Stage All**, **Unstage All**, **Refresh** |

[Checkpoint review](/guide/checkpoints) and Git staging are independent.
Check which view owns the file before choosing **Undo All Changes** or **Discard Changes**.

## Core commands

Type `/` at the start of the prompt to see registered commands and custom files, including their descriptions and argument hints.
Use `↑` and `↓` to select a row and `Tab` to complete the name.
`Enter` runs an exact match or completes a partial one.
A space closes the picker so you can type arguments.
A slash inside the message is ordinary text.

### Sessions and models

| Command | Effect |
| --- | --- |
| `/help` | Show built-in help and any help rows supplied by plugins. Use the `/` picker for live suggestions |
| `/clear`, `/new` | Start a fresh chat and keep the previous session in history if it contains messages |
| `/fork` | Branch from this session with its conversation and chat settings |
| `/resume` | Resume a suspended foreground turn. Confirm an unknown model outcome only if you accept the risk of sending the request twice |
| `/model` | Choose a model for this chat's next turn |
| `/model default` | Change the Workspace default in a trusted folder or the User default elsewhere. Existing chat overrides stay in place |
| `/export` | Export the session as Markdown |
| `/init` | Create a `COMONAD.md` template in the first workspace folder if missing |

The chat **Stop** action leaves delegated work running.
Use **Comonad: Stop All Subagents** to interrupt that work and the task card's **Resume** to continue it.
See [Orchestration](/guide/orchestration).

### Inspection and maintenance

| Command | Effect |
| --- | --- |
| `/status` | Check work mode, model, workspace, sandbox and usage |
| `/permissions` | Inspect next-turn capabilities, permission rules, approval policies, network and sandbox |
| `/audit [call_id]` | List up to 20 recent terminal events or reconstruct one tool decision by call ID |
| `/context` | Inspect the context window, token breakdown and last request |
| `/cost` | Check today's usage and session totals, including cache, summary and cost figures when available |
| `/summarize [notes] [--rebuild]` | Extend the summary or rebuild it from the full chat. `/compact` and `/compress` are aliases |
| `/clean [--all] [--dry-run]` | Clean stale scratch directories. `--all` ignores the retention period. Use `/clean --dry-run` to see counts before removal |

If an edit fails, try `/permissions`, then `/audit`, then `/audit <call_id>` with the ID from the event.
The [decision trace](/guide/audit) shows which check decided that call.

### Review and generation

| Command | Effect |
| --- | --- |
| `/review [focus]` | Ask the model to review changes in Read mode with network off. Try `/review missing tests` |
| `/continue` | Continue the last message |
| `/impersonate` | Draft your next message |
| `/swipe` | Generate another version of the last reply |
| `/regenerate` | Generate the last reply again |
| `/quiet [text]` | Keep a copyable reply card outside the model transcript. The card can include thinking, read-only tool calls and images. It survives reloads until dismissed |

Use **Comonad: Review Changes** for the [file review and undo controls](/guide/checkpoints).

## Skills

`/skills` lists user-invocable skills and the issue count.
`/skills <name>` shows one skill's metadata and path without starting a turn.
Use a qualified ID such as `/skills comonad:demo` to distinguish namesakes.
To run a skill, select it from the `$` picker in a regular message.
See [Running a skill](/guide/skills#running-a-skill).

## Custom commands

Save a Markdown file as `.comonad/commands/explain.md` in a trusted workspace or `~/.comonad/commands/explain.md` for your user account.

```markdown
---
description: Explain the selected source file
argument-hint: <path>
---

Explain how @$ARGUMENTS works. Identify the entry point and one important dependency.
```

Run `/explain src/main.ts` with a path that exists in the workspace.
Comonad substitutes `$ARGUMENTS` and resolves the resulting `@src/main.ts` with the usual file, folder, symbol and line-range rules.
A custom command sends a prompt to the model.
Review its text and included files before running it.

| Field | How it works |
| --- | --- |
| `name` | Defaults to the filename without `.md`. Start with a letter and use letters, digits, underscores or hyphens. A registered command wins a name collision |
| `description`, `argument-hint` | Supply the picker's description and hint. `hint` also works |
| `allowed-tools`, `model` | Parsed as metadata. The current command expander does not enforce a tool allowlist or select a model from these fields |

A command can include inline shell snippets written as `` !`shell` ``.
Comonad processes them after argument substitution, so review arguments as well as the template.
On a supported trusted editor host these snippets run before the turn, outside the interactive tool approval flow, using the workspace root and file-level sandbox, network and denied-read settings.
Each has a 20-second timeout.
Restricted, untrusted or nested hosts can return a failure note instead.
Use the normal shell tools when a command needs a tool approval.
Text such as `$name` in command arguments does not create a skill mention.

## Next

- [Chat](/guide/chat) covers the composer, session history and generation menu.
- [Safety](/guide/safety) explains the permissions of the resulting turn.
