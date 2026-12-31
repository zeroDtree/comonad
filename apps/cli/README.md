# Comonad CLI

Use Node.js 22.15 or newer. Run `comonad --help` for all commands.

Configure an OpenAI-compatible endpoint and supply its key through an environment variable.

```sh
comonad config provider localtest http://127.0.0.1:8080/v1 --model default_model --key-env LOCAL_MODEL_KEY
comonad model list
comonad run --json "Summarize this project"
comonad session list
```

By default, projects are untrusted. Use `--trust` once or `comonad config trust` to remember a workspace.
Use `comonad config untrust` to remove the grant. Review the project first. With trust, interactive
approvals can permit edits. For automation, file edits and sandboxed commands need explicit flags.
An unanswered prompt is denied. Hooks, MCP and project plugins require separate opt-ins.
An in-process plugin can access the entire process, including credentials.

User settings live in `~/.comonad/settings.json`. Set `COMONAD_HOME` to replace the home directory.
The CLI keeps sessions, audit records, attachments, journals, scratch files and plugin state under
`~/.comonad/state/`. It does not read VS Code SecretStorage.

Distributed under AGPL-3.0-only. See the repository for source and third-party notices.
