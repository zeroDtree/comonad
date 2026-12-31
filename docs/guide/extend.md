# Extending

Choose [skills](/guide/skills) for reusable instructions, [custom commands](/reference/commands#custom-commands) for prompt templates and [MCP](#mcp) to connect an existing tool server.
For a new tool or file format, write a [Cordis](https://github.com/cordiverse/cordis) plugin.
Plugins run code on the workspace host.
Review the code and its dependencies before trusting a project or installing a plugin.

```mermaid
flowchart TB
  Host["host · log · settings<br/>built in"] --> Tree["Cordis tree"]
  Tree --> Agent["agent"]
  Tree --> Tools["tools"]
  Tree --> LLM["llm"]
  Tree --> UI["chat · settings · views"]
  Tree --> Checkpoints["checkpoints"]
  Tree --> Plugins["your plugins"]
```

The tools, model adapters and views share one Cordis context.
A plugin declares the services it needs, registers its own features and releases them when disabled.

## Rows

In a trusted workspace, add this entry to `.comonad/cordis.yml`.
If the file already has entries, append the list item.

```yaml
- id: mine
  name: ./mine.mjs
  config:
    greeting: hello
```

Comonad loads built-ins first, followed by `~/.comonad/cordis.yml` and then the trusted project's list.
Later entries with the same `id` can override earlier ones.
A row with `disabled: true` switches that plugin off.
`./` and `../` paths are relative to the file that supplied `name`.
You can also use `~/`, an absolute path, a built-in name or a package name.
The example therefore looks for `.comonad/mine.mjs`.

## Write a plugin

Save this file as `.comonad/mine.mjs` alongside the YAML file.

```js
export const name = 'mine'
export const inject = ['tools']

export function apply(ctx, config) {
  ctx.tools.register({
    name: 'hello',
    description: 'Return the configured greeting.',
    capability: 'ro',
    needsNetwork: false,
    needsWorkspace: false,
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    execute: async () => String(config?.greeting ?? 'hello'),
  })
}
```

1. Open **Settings → Plugins** and choose **Refresh from config** if the row has not appeared.
2. Check that `mine` loaded and that **Settings → Tools** lists `hello`. If you edited just the module, reload the VS Code window to reload its code.
3. In Read mode, ask “Call the hello tool and show me its result.” Approve the call if prompted. The result should be `hello`.
4. Disable `mine` to remove the tool.

Declare services in `inject`.
A missing dependency leaves the plugin pending.
The plugin host itself is available via `ctx.get('plugins')`.
A plugin may export a Schemastery `Config` schema to validate configuration before `apply`.
Tool registration already belongs to the plugin's lifecycle.
For resources with an explicit cleanup function, return it from `ctx.effect` as in the next example.
A failed row reports its own error and the other rows can still load.

## Reference resolvers

A resolver recognizes file content and returns typed parts.
This one-line format uses a `%MYF` header followed by UTF-8 text.
Save it as `.comonad/my-format.mjs` and append `- { id: my-format, name: ./my-format.mjs }` to the project list.

```js
export const name = 'my-format'
export const inject = ['references']

export function apply(ctx) {
  ctx.effect(() => ctx.references.register({
    id: 'my-format',
    priority: 10,
    extensions: ['.myf'],
    claim: ({ reference, path, head }) =>
      (!reference.range || (reference.range.start === 1 && reference.range.end === 1)) &&
      path.endsWith('.myf') && new TextDecoder().decode(head.subarray(0, 4)) === '%MYF',
    resolve: async (input) => {
      const bytes = await input.readBytes(input.limits.maxReadBytes)
      const text = new TextDecoder().decode(bytes.subarray(4))
      if (text.trimEnd().includes('\n')) throw new Error('Expected one line')
      return [{ kind: 'text', form: 'file', source: { path: input.displayPath }, text }]
    },
  }))
}
```

Create `example.myf` containing the single line `%MYFhello` and select the range `@example.myf:1-1` in the composer.
The resolver returns `hello`.
A bare `@file` for ordinary text can carry just a source reference until the content is requested.
The reference service checks paths, read scope, duplicates and size limits.
Lower `priority` values are tried first.
Once a resolver claims the file, a failure is reported as an error.
For a document resolver with page handling, see `plugins/pdf` in the repository.

## Install and manage

**Settings → Plugins → Install…** offers bundled plugins and a folder picker.
**Markdown math (KaTeX)** is installed by default on compatible chat hosts.
**PDF documents** is optional.
An installation copies the plugin to `~/.comonad/plugins/<id>` and records it in the user list.

Select a plugin to inspect its dependencies, providers and affected dependents.
Check its status and **Path** to diagnose a missing module.
Use **Comonad: Show Log** for the underlying error.

**Disable** and **Enable** update the trusted project list when it declares the ID.
Otherwise they update the user list if it declares the ID.
For an undeclared built-in, the toggle goes to the trusted project when available and to the user list otherwise.
The editor rewrites that YAML list without preserving comments.
**Uninstall** removes matching rows from the user and trusted project lists and deletes the managed installation copy.
A separately referenced source folder stays in place.

## DeepSeek Harness plugins

The `harness` row supports [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) tool definitions and tool events.
To see a denial before execution, add this row and save the following module as `.comonad/permission-gate.mjs`.
With `mine` enabled, the `hello` call now returns the plugin's refusal.
Disable `permission-gate` before testing another policy.

```yaml
- { id: permission-gate, name: ./permission-gate.mjs }
```

```js
export const name = 'permission-gate'
export const inject = ['tools']

export function apply(ctx) {
  ctx.on('tools/pre-execute', (exec, next) =>
    exec.name === 'hello'
      ? { kind: 'deny', reason: 'Greeting tool disabled by policy.' }
      : next(),
  )
}
```

`ctx.tools.register` accepts both tool formats.
The supported events are `tools/pre-execute`, `tools/execute`, `tools/post-execute` and `tools/result`.
Comonad shares `@deepseek-ai/cordis` and `@deepseek-ai/schemastery` and provides helpers for `@deepseek-ai/dsh-brand`, `@deepseek-ai/dsh-tools` and `@deepseek-ai/dsh-llm`.
Other imports follow normal Node resolution.
Internal agent and session APIs are outside this compatibility layer.

## Hooks

In VS Code, user hooks live in `hooks.json` under the extension's global storage.
The host can load them even in an untrusted workspace.
A trusted workspace can append handlers in `.comonad/hooks.json`.
The [CLI](/guide/cli) also requires explicit host access for hooks and project plugins.

Hooks can run host commands or send event data to an external service.
Inspect the configuration first.
A command hook starts a process directly, outside the shell tool approval flow.
This example blocks the sample `hello` tool on a host with `node` on its path.

```json
{
  "PreToolUse": [
    {
      "matcher": "hello",
      "hooks": [
        {
          "type": "command",
          "command": "node",
          "args": ["-e", "console.error('Greeting disabled by hook.'); process.exit(2)"]
        }
      ]
    }
  ]
}
```

- Events are `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure` and `Stop`.
- Handlers can be `command`, `http`, `mcp_tool` or `prompt`. Matching handlers run concurrently.
- For tool events, `matcher` can name one tool or a list separated by commas or `|`. A handler's optional `if` tests a permission rule against the call.
- A command receives the event as JSON on standard input. Exit code 2 blocks a synchronous `PreToolUse` call. Standard error supplies the reason.
- A handler can return JSON with `hookSpecificOutput.permissionDecision: "deny"`, a `permissionDecisionReason` or `updatedInput` for a pre-tool call. `updatedInput` replaces the arguments. An `allow` decision cannot grant permissions withheld by policy.
- A command with `async: true` can queue `additionalContext` for a later turn. It cannot block the current call.

If the hook has no effect, check the JSON, the tool name, workspace trust and the host log.
Missing or malformed hook files are skipped.

## Other extension points

| Mechanism | Where to configure it |
| --- | --- |
| Project instructions | `COMONAD.md` and `.comonad/instructions.md` in a trusted workspace and up to two parent directories. At each level `AGENTS.md` applies when `COMONAD.md` is absent |
| Project rules | `.comonad/rules/*.md` at the workspace root |
| [Skills](/guide/skills) | A `<name>/SKILL.md` directory in a supported user or project location |
| [Commands](/reference/commands#custom-commands) | `.comonad/commands/*.md` or `~/.comonad/commands/*.md` |
| Memory | Agent-managed `MEMORY.md`, read or appended through `memory` |
| [Turn graph](/guide/graphs) | The `graph` setting plus plugin-provided nodes and routes |

### Subagent roles

Add `.comonad/agents/writer.md` in a trusted project or `~/.comonad/agents/writer.md` for your account.
The body supplies instructions and the frontmatter selects capabilities and tools.

```markdown
---
name: writer
description: Write a focused technical note.
mode: sw
network: false
capabilities: [ro, rw, shell_ro]
tools: [read_file, grep_files, write_file, edit_text, message]
maxTurns: 20
maxTools: 60
maxTokens: 0
maxMilliseconds: 0
---

Read the relevant source files and write the requested note.
List the files you changed and cite the evidence for each claim.
```

To allow this custom role to edit files, use **Settings → Subagents → Write files** or merge the following entry into [settings](/reference/settings#orchestrator-and-subagents).

```json
{ "subagents": { "writer": { "files": true, "test": false } } }
```

The role ID comes from `name` or the filename without `.md`.
It is lowercased, starts with a letter or digit and can contain ASCII letters, digits, `.`, `_` and `-`, up to 64 characters.
A task selects it with `"role": "writer"`.
When a custom role replaces a built-in ID it loses the built-in default grants.

- `mode` or `workMode` defaults to `ro`. Capabilities must fit that mode and the child limit of `ro`, `ro_plan`, `rw`, `shell_ro` and `shell_test`. Risk is derived. Network requires both `network: true` and parent permission.
- `tools` selects from available tools. Omitting the list leaves read-only tools. Use `disallowedTools` to exclude names.
- A custom role needs explicit grants in `subagents` for tracked file writes (`files`) or `run_shell_test` (`test`). Frontmatter alone cannot grant them. Each settings entry replaces both switches.
- Children cannot write plans, run the full shell, ask you questions or delegate. Parent policy and [approval rules](/guide/orchestration#approval-and-limits) still apply.
- Under `subagentBudgetMode: custom` the four `max…` fields tighten the corresponding child limits. Zero means unlimited. The default `inherit` copies the parent's limits and ignores these fields. A task can impose tighter limits in either mode.

### MCP

Use **Settings → MCP** to add a stdio command (`command`, `args`, `env`) or a streamable HTTP endpoint (`url`, `headers`).
Review the server and its tool descriptions before enabling it.
A stdio server starts a host process.
Settings classify the exposed calls, so label every mutating tool appropriately.

The following [settings](/reference/settings#mcp) example stays disabled until you replace the placeholder URL and enable the server.

```json
{
  "mcpServers": {
    "docs": {
      "enabled": false,
      "url": "https://example.invalid/mcp",
      "capability": "ro",
      "writeTools": ["publish"],
      "exclude": ["delete"]
    }
  }
}
```

Tools appear as `server__tool` with names normalized.
Per-tool `overrides` take priority over `writeTools` and the server `capability`, which defaults to `ro`.
HTTP tools require network by default.
In this example `docs__publish` requires `rw` and `delete` is omitted.

Save or choose **Reload** to reconnect and check **Running servers**.
Otherwise a chat turn can connect lazily.
Disabling a server closes its connection and removes its tools.
A Workspace `mcpServers` list replaces the complete User list.
Check headers and environment values before sharing a workspace file.

## Next

- [Tools](/reference/tools) lists built-in tools and capabilities.
- [Safety](/guide/safety) explains how calls are checked.
- [Development](/development) covers the test host and public plugin APIs.
