# Comonad CLI

Use Node.js 22.16 or later in the 22.x line, or Node.js 24 or newer.
Install the local archive from the repository root on macOS or Linux.

```sh
npm install --global --prefix "$HOME/.local" --ignore-scripts ./dist/release/comonad-cli-1.3.1.tgz
export PATH="$HOME/.local/bin:$PATH"
comonad --help
```

## First turn

Use your own OpenAI-compatible server URL and model.
Supply `LOCAL_MODEL_KEY` through the environment.

```sh
comonad config provider lab http://127.0.0.1:8080/v1 --model example --key-env LOCAL_MODEL_KEY
comonad model list
comonad run --json "Summarize this directory"
comonad session list
comonad chat
```

`run --json` writes versioned JSON Lines and one final `end` event per turn.
Exit codes are 0 for success, 1 for failure, 2 for invalid arguments, 3 for denial, 4 for pause and 130 for cancellation.
Use `comonad session resume ID` to open a saved session.
Resuming a model request with an unknown outcome may incur another charge.

## Permissions and state

Projects start untrusted.
Use `--trust` once or `comonad config trust` to remember a reviewed workspace.
Use `comonad config untrust` to revoke the grant.
Scripts need explicit write, shell and network grants.
Hooks, MCP servers and project plugins have separate switches.
An in-process plugin can access the entire process, including credentials.

User settings live in `~/.comonad/settings.json`.
`COMONAD_HOME` replaces the home directory.
The CLI stores sessions, audit, attachments, journals, scratch and plugins under `~/.comonad/state/`.
It does not read VS Code SecretStorage.
POSIX `config set-key ID` reads one key from a pipe and stores it unencrypted in an owner-only file.
On Windows, use environment credentials and `--trust` for the current invocation.

## Integrations

- `comonad plugin install comonad-plugin-pdf` enables PDF extraction in the CLI.
- `comonad acp` serves ACP v1 over stdio.
- `comonad-ssh --help` explains one-shot model access from a remote POSIX workspace.
  It requires OpenSSH and an existing trust relationship with that server.

Distributed under AGPL-3.0-only.
See `LICENSE`, `dist/NOTICE` and `dist/THIRD_PARTY_NOTICES.md`.
