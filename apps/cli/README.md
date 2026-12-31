# Comonad CLI

Run a prompt in a script, chat in a terminal or connect an editor over ACP v1.
The CLI shares its agent and file tools with Comonad for VS Code.
Terminal and ACP sessions use the same history, separate from VS Code.

## Install the CLI

Use Node.js 22.16 or later in the 22.x line, or Node.js 24 or newer, with `node:sqlite` enabled.
Download `comonad-cli-1.4.0.tgz` and `SHA256SUMS` from the same [GitHub release](https://github.com/zeroDtree/comonad/releases/latest) into an empty directory.
On macOS or Linux, run the following commands in that directory.

```sh
pkg=comonad-cli-1.4.0.tgz
grep -F "  $pkg" SHA256SUMS | shasum -a 256 -c - &&
  npm install --global --prefix "$HOME/.local" --ignore-scripts "./$pkg"
export PATH="$HOME/.local/bin:$PATH"
comonad --version
comonad --help
comonad-ssh --help
```

To build from source, run `pnpm install --frozen-lockfile` and `pnpm release:local` at the repository root with Node.js 24 and pnpm 11.9.0.
Then run the installation commands above in `dist/release/`.

## Run a first turn

Open a small project and check `comonad config show` for the resolved workspace, settings path and trust state.
To isolate an experiment, set `COMONAD_HOME` to an empty private directory outside the project before configuring a provider.

Use an existing OpenAI Chat Completions endpoint, replacing the URL and model below.
Supply `LOCAL_MODEL_KEY` in the environment.
Choose a fresh provider ID since the configuration command replaces a matching user entry and selects its model.

```sh
comonad config provider lab http://127.0.0.1:8080/v1 --model example --key-env LOCAL_MODEL_KEY
comonad model list --json
comonad run --json "Reply with OK without using tools."
comonad chat
```

The list reads configuration offline.
The first `run` contacts the provider.
In `chat`, use `/context` to inspect the conversation, `/fork` to branch or `/exit` to leave.
Use `comonad session list --json` to find saved IDs.
`comonad session resume ID` can retry a suspended request and incur a second charge if the earlier outcome is unknown.

## Automate a turn

```sh
printf '%s\n' 'Summarize this directory' | comonad run --json
```

Read stdout as JSON Lines v1, keep stderr separate and check the process exit code.
Use `delta.text` for live output and the single `end` event's `status`, `text` and `exitCode` for the result.
A usage error can occur before the first event.

| Exit | Meaning |
| --- | --- |
| 0 | Completed |
| 1 | Failed |
| 2 | Invalid invocation |
| 3 | Tool access denied |
| 4 | Paused, inspect `outcome` before retrying |
| 130 | Cancelled |

## Permissions and state

New projects start untrusted.
After reviewing the workspace, use `--trust` once or `comonad config trust` to remember it on POSIX.
Use `comonad config untrust` to revoke the grant.
Automation needs separate `--allow-write`, `--allow-shell` and `--allow-network` grants for those tools.
Model requests still send context to the selected provider.
Hooks, MCP servers and project plugins each need a separate switch.
An in-process plugin can access the entire process, including credentials.

User settings live in `~/.comonad/settings.json`.
`COMONAD_HOME` replaces the parent of `.comonad/`.
The CLI stores sessions, audit, attachments, journals, scratch and plugin state under `~/.comonad/state/`.
VS Code SecretStorage is unavailable to the CLI.
On POSIX, `comonad config set-key ID` reads one key from a pipe and stores it unencrypted in an owner-only file.
Use environment credentials and `--trust` per invocation on Windows.

## Integrations

| Goal | Command |
| --- | --- |
| Enable PDF extraction in the CLI | `comonad plugin install comonad-plugin-pdf` |
| Serve an editor over a dedicated JSON-RPC connection | `comonad acp --cwd /absolute/project` |
| Run tools on a remote POSIX host with model access on the SSH client | `comonad-ssh --cwd /srv/project build-host -- --model local/lab:example --json "Summarize the project"` |

The SSH wrapper needs OpenSSH, a trusted host key and loopback reverse forwarding.
See the [terminal guide](https://github.com/zeroDtree/comonad/blob/main/docs/guide/cli.md) for session recovery and permission examples.

Distributed under AGPL-3.0-only.
See `LICENSE`, `dist/NOTICE` and `dist/THIRD_PARTY_NOTICES.md`.
