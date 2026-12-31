# Skills

A skill packages a reusable workflow as a folder containing `SKILL.md` and optional resources.
You can select it for a single message, or let the model load it when its description matches the task.
Comonad follows the [Agent Skills format](https://agentskills.io/specification) and requires no Comonad-specific fields.

## Try a skill

1. In a trusted workspace, create `.comonad/skills/demo/SKILL.md` with the contents below.
2. Send `/skills comonad:demo` to check the path and metadata without calling the model.
3. In a new message, type `$demo`, press `Tab` to select the skill, then add “Explain how to run this project’s tests.”
4. Check that the name appears as a single chip before sending. Click the chip in the sent message to inspect the file.

```markdown
---
name: demo
description: Explain a repository's test workflow with references to the files that define it.
---

Read the project instructions and test configuration.
List the test commands you find and cite the source file for each.
Flag prerequisites that are missing from the documentation.
```

A pasted `$demo` is plain text.
**Comonad Skills: Copy Skill Mention** copies the spelling of the ID.
Use the completion picker to create an active mention.

## Where skills live

| Source | Trusted workspace | User account |
| --- | --- | --- |
| `comonad` | `.comonad/skills/` | `~/.comonad/skills/` |
| `claude` | `.claude/skills/` | `~/.claude/skills/` |
| `codex` | `.agents/skills/` | `~/.agents/skills/` |
| `copilot` | `.github/skills/` | `~/.copilot/skills/` |

The project paths start at the open workspace root.
Comonad checks the immediate children of each listed directory, without walking up to parent repositories or down into subprojects.
User locations are scanned even when the workspace is untrusted.
In a remote workspace these locations belong to the workspace host.

The **Skills** view groups entries by scope and source.
Select a skill to open it or use the context menu to reveal its directory.
Changes are normally picked up after a short delay.
Use **Comonad Skills: Refresh** to force another scan.
Look under **Issues** for invalid files.

## SKILL.md

The file must start with YAML frontmatter between `---` lines.
Everything after it is the Markdown workflow.
YAML block scalars and nested mappings are supported.

| Field | Meaning |
| --- | --- |
| `name` | Required, 1–64 lowercase letters or digits with optional single hyphens between groups. Must match the directory name, for example `pdf-processing` |
| `description` | Required, 1–1,024 characters. Explain when to use the skill. Index previews fold whitespace and stop at 240 characters |
| `license`, `compatibility`, `metadata` | Information for readers and compatible clients |
| `argument-hint` | Hint shown with the metadata |
| `user-invocable` | Defaults to `true`. Set to `false` to hide from the picker and the `/skills` list |
| `disable-model-invocation` | Defaults to `false`. Set to `true` to remove the skill from the model index and refuse tool loads |
| `allowed-tools` | Compatibility metadata only. It grants no permission |
| `context` | `fork` is unsupported. The instructions run inline and the tool reports the limitation |

Unknown fields are retained in the raw frontmatter and otherwise ignored.
The full file, including frontmatter, must fit within 256 KiB.
Keep the main workflow short and put detailed notes, scripts and assets beside it.
Only `SKILL.md` is required in this example.

```text
.comonad/skills/demo/
  SKILL.md
  references/notes.md
  scripts/check.py
```

## Three stages of loading

1. **Discovery.** Comonad reads each `SKILL.md`, validates it and computes its SHA-256. Multiple links to the same directory are deduplicated by real path.
2. **Index.** The prompt lists names and short descriptions for model-invocable skills. Above 4,000 characters the index falls back to names and a search hint. No eligible skills means no index.
3. **Load.** A selected mention inserts the body into the current turn. A `skill` tool call can additionally return the root, hash and a resource manifest. The model uses `read_file` for the actual resources.

The manifest contains relative paths and sizes for up to 200 files, descending at most two directory levels below the skill root.
It skips `SKILL.md`, hidden files and directories, `node_modules` and symlinks.
Discovery and loading never execute scripts.

## Identity and precedence

A canonical ID has the form `source:name`.
A trusted project skill shadows a user skill with the same ID.
Different sources can provide the same name, such as `claude:demo` and `comonad:demo`.
Use the full ID to select one explicitly.

The model's tool requires a unique match for a bare name.
For a user mention with several matches, exactly one must be user-invocable.
Otherwise the message retains the text and shows a hint to select a source.

## Running a skill

In the composer, type `$` or `＄` and select a row with `Enter` or `Tab`.
Hover over a suggestion to see the description.
After completing a name with `Enter`, press `Enter` again to send.
Backspace or Delete removes a whole chip.

A message can contain up to 20 skill mentions and `@` references combined.
Comonad loads each distinct skill once in selection order.
For each load it adds a `<skill>` block to the turn, followed by shared guidance and your original text under `## Task`.
Select it again to apply it on another turn.
Custom command arguments such as `$ARGUMENTS` remain ordinary text.

| Goal | How |
| --- | --- |
| Browse skills you can select | Send `/skills` |
| Check one file without loading its body | Send `/skills comonad:demo` |
| Explicitly apply the instructions | Select `$demo` and send your task beside it |
| Let the model search | The `skill` tool supports `{}` to list and `{"query":"test"}` for case-insensitive substring search, up to 20 results |
| Let the model load one skill | The tool takes `{"name":"comonad:demo"}` or a unique bare name |

The `skills` [setting](/reference/settings#skills) controls the prompt index.
Turning it off still permits explicit mentions and tool calls.
Disabling the `skill` tool removes that model loading path and the index.
The `catalog` service also supplies commands, roles and the agent, so disabling that plugin affects much more than skills.

## Security

A skill provides instructions under the existing system constraints, workspace trust, work mode, approval and sandbox rules.
Review a skill before selecting it, especially if it asks for a command or a network request.
Loading a skill can send its text and path to the selected model.
Keep secrets out of skill files.

A script runs only through a separate authorized command.
Shell commands start in the configured working directory.
Use an absolute path for user-level scripts when access permits.
In `workspace-read` and `workspace-only`, `read_file` cannot read user skill resources outside the workspace.
Place reviewed project resources in a trusted project directory if needed.

Each successful load writes a `kind: "skill"` audit entry with ID, source, scope, path, hash and `via: "mention"` or `via: "tool"`.
Look in `audit/<day>.jsonl` in Comonad storage.
See [Decision trace](/guide/audit).

## Verifying

| Symptom | Check |
| --- | --- |
| Nothing appears under Skills | Confirm workspace trust and the exact `<root>/<name>/SKILL.md` layout. A missing file is skipped silently |
| File appears under Issues | Check YAML, size, matching folder name and description. Excess YAML aliases are rejected |
| The picker omits the skill | Check `user-invocable` and look for a project override with the same ID |
| The tool refuses the skill but the picker works | Check `disable-model-invocation`. Setting it to `true` makes the skill manual-only if user invocation remains enabled |
| The body loaded but a resource did not | Check the manifest limits and the sandbox read scope |
| A name was sent literally | Select the completion before sending. Pasted text alone creates no mention or mention audit entry |

## Limits

The four source conventions are fixed.
Comonad does not install, synchronize or export skills through a marketplace.
Agent Plugin packages, MCP skills and VS Code `chatSkills` contributions are outside this loader.
It uses substring search and records identity by path, ID and hash, with no content snapshot or separate activity panel.
For work split across agents, use [Orchestration](/guide/orchestration).

## Next

- [Commands](/reference/commands) covers custom slash commands.
- [Tools](/reference/tools#skills) describes tool arguments.
- [Extending](/guide/extend) covers plugins, hooks and roles.
- [Safety](/guide/safety) explains tool authorization.
