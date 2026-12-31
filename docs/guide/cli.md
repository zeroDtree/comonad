# Comonad in a terminal

The CLI runs the same agent, tools and checkpoint journal as the VS Code workspace extension.
It has its own sessions and plugin copies.
For a first run, use a small workspace and a provider you control.

## Install a local build

Use Node.js 22.16 or later in the 22.x line, or Node.js 24 or newer.
From the repository root, [build the archives](/development#build-and-test) and install the CLI tarball.
The installer fetches two public tokenizer packages.
The commands below use a user-owned prefix on macOS or Linux.

```sh
npm install --global --prefix "$HOME/.local" --ignore-scripts ./dist/release/comonad-cli-*.tgz
export PATH="$HOME/.local/bin:$PATH"
comonad --version
comonad --help
```

## Connect a model

This example uses an existing OpenAI-compatible server.
Replace its URL and model name with yours and supply `LOCAL_MODEL_KEY` through your environment or secret manager.

```sh
comonad config provider lab http://127.0.0.1:8080/v1 --model example --key-env LOCAL_MODEL_KEY
comonad model list
comonad run "Summarize this directory"
comonad chat
```

`config provider` writes to the user settings file and selects the new model.
A later `comonad config model lab:example` changes the selection.
`comonad config show` and `model list` work offline.
Use `COMONAD_HOME` to change the directory containing `.comonad/`.
For example, set it to an empty private directory before configuring a separate test profile.

The CLI prefers an environment credential unless the provider sets `keySource`.
On POSIX systems, pipe a single line from a secret manager to `comonad config set-key lab` to store a private credential.
Use `comonad config delete-key lab` to remove it.
On Windows, use environment credentials and grant trust per invocation.

## Control what a turn can do

Projects start untrusted.
Read the project configuration before granting trust.
`--trust` applies to this invocation, `comonad config trust` remembers the current workspace and `comonad config untrust` revokes that grant.
Select another workspace with `--cwd DIR`.

| Option | Effect in a trusted workspace |
| --- | --- |
| `--allow-write` | Allow file edits subject to the session's permissions and approvals |
| `--allow-shell` | Enable sandboxed commands and Git inspection within the applicable policy |
| `--allow-network` | Allow tools with network access under the configured policy |
| `--allow-hooks`, `--allow-mcp` | Start configured hooks or MCP connections |
| `--allow-plugins` | Load project JavaScript in the CLI process, with full process access |

In a terminal, an interactive session can ask before editing.
For a script, use explicit grants.
An unanswered approval is denied.
An explicit grant cannot override a lower policy limit.
The model request still sends context to the configured provider.
See [security and trust](/architecture/security) before enabling executable integrations.

## Continue work

```sh
comonad session list --json
comonad session resume SESSION_ID
comonad run --session SESSION_ID --json "Summarize the remaining changes"
```

Use `/new`, `/fork`, `/context`, `/resume` and `/exit` inside `chat`.
Press Ctrl+C to cancel.
A noninteractive resume with no new prompt returns the last assistant message or explicitly resumes a suspended turn.
A disconnected bridge may have already sent the model request.
Inspect the session before deciding to retry.

## Read JSON Lines

`comonad run --json` writes one JSON object per line.
Each event has `version: 1`, `sessionId`, `turnId` and `type`.
A turn starts with `start`, may emit `delta`, `notice`, `tool`, `approval` and `question`, then finishes with one `end`.
Use `end.text` for the complete result or concatenate the deltas for a live view.
Diagnostics go to stderr.
The list commands return a single JSON array.

| Exit | Meaning |
| --- | --- |
| 0 | Completed |
| 1 | Failed |
| 2 | Invalid invocation, which may fail before a turn starts |
| 3 | Tool access denied |
| 4 | Paused, inspect `outcome` before resuming |
| 130 | Cancelled |

For an editor integration, launch [`comonad acp`](/architecture/acp) on a separate stdio connection.

## Install the PDF reader

```sh
comonad plugin list
comonad plugin install comonad-plugin-pdf
comonad plugin uninstall comonad-plugin-pdf
```

The CLI manages the bundled IDs under `~/.comonad/state/extensions/`.
The PDF reader needs the reference service and is optional.
Formula rendering needs the editor's chat webview.

## Use a model on the SSH client

Install both CLI commands locally and install `comonad` on the remote POSIX host.
Configure a local provider and verify the server's SSH host key first.
The server must allow a reverse forward restricted to loopback.
Use an SSH server configured with `GatewayPorts no` or `clientspecified`.

```sh
comonad-ssh --cwd /srv/project build-host -- --model local/lab:example --json "Summarize the project"
```

The wrapper starts one local model service and one remote `run`.
Use `--local PATH` and `--remote PATH` before the hostname if either executable is outside the login PATH.
Only ordinary prompt text belongs on the command line.
The prompt can be visible in process listings.
See [hosts and transport](/architecture/hosts-and-transport) for credential flow and failure handling.

If the connection breaks after dispatch, inspect the `end` event and the remote history first.
An unknown outcome can mean the previous request was already billed.
To deliberately retry a paused turn, repeat the workspace and relevant permission flags.

```sh
comonad-ssh --cwd /srv/project --resume SESSION_ID build-host -- --json
```
