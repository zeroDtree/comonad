# Comonad in a terminal

Use `run` for one prompt, `chat` for an interactive session or [ACP](../architecture/acp) to connect an editor.
The CLI shares the agent, tools and journal implementation with VS Code.
The two applications keep separate histories and plugin copies.

## Install the CLI {#install-a-local-build}

Use Node.js 22.16 or later in the 22.x line, or Node.js 24 or newer, with `node:sqlite` enabled for session writes.
Starting with v1.4.0, [GitHub Releases](https://github.com/zeroDtree/comonad/releases/latest) includes a CLI archive.
Download the file named `comonad-cli-<version>.tgz` and `SHA256SUMS` from the same release into an empty directory.

On macOS or Linux, run the following commands in that directory.
The first command checks the archive against the release checksum. npm then installs the CLI and its two tokenizer dependencies.

```sh
grep '  comonad-cli-' SHA256SUMS | shasum -a 256 -c - &&
  npm install --global --prefix "$HOME/.local" --ignore-scripts ./comonad-cli-*.tgz
export PATH="$HOME/.local/bin:$PATH"
comonad --version
comonad --help
comonad-ssh --help
```

On Linux you can replace `shasum -a 256 -c -` with `sha256sum --check -`.
If verification fails, download both files again and check that they belong to the same release.

To [build from source](/development#package-and-verify), use Node.js 24 and pnpm 11.9.0 in the repository root.
Run `pnpm install --frozen-lockfile` followed by `pnpm release:local`.
Then run the installation commands above in `dist/release/`.

Open a small project and run `comonad config show`.
Check `workspace`, `trusted` and `settings` before making changes.
The CLI and VS Code workspace extension can share the same user settings file on one machine.
To isolate an experiment, set `COMONAD_HOME` to a new private directory outside the project before adding a provider.
Comonad appends `.comonad/` to that path.

## Connect a model

This command configures a custom OpenAI Chat Completions provider.
Choose a fresh lowercase ID, as `config provider` replaces a matching user entry and selects its model.
Use your HTTP(S) base URL without a query or fragment and replace `example` with the actual model ID.
Supply `LOCAL_MODEL_KEY` in the environment.

```sh
comonad config provider lab http://127.0.0.1:8080/v1 --model example --key-env LOCAL_MODEL_KEY
comonad model list --json
comonad run --json "Reply with OK without using tools."
comonad chat
```

`model list` shows the default model for each effective provider offline.
The next line sends a real prompt and may incur a charge.
Look for `"status":"ok"` in the final event before opening a chat.

Set a user default with `comonad config model lab:example` or pass `--model lab:example` to `run` to select a model for a turn.
Restart open CLI or ACP processes to pick up changes to settings.

The CLI prefers environment credentials unless the provider specifies `keySource`.
The CLI cannot read VS Code SecretStorage.
On POSIX, pipe a single line from a secret manager to `comonad config set-key lab` to store an unencrypted, owner-only credential for a user provider.
Use `comonad config delete-key lab` to remove the stored key.
Providers with the same base URL can share that key.
On Windows, use environment credentials and grant trust per invocation.

## Control what a turn can do

New workspaces start untrusted.
Review the project configuration before granting trust.
`--trust` applies once, `comonad config trust` remembers a POSIX workspace and `comonad config untrust` revokes that grant.
Select another workspace with `--cwd DIR`.

| Option | Effect in a trusted workspace |
| --- | --- |
| `--allow-write` | Allow file edits subject to session policy and approvals |
| `--allow-shell` | Enable sandboxed commands and Git inspection when a usable OS sandbox is available |
| `--allow-network` | Allow network tools under the configured policy |
| `--allow-hooks`, `--allow-mcp` | Start configured hooks or MCP connections |
| `--allow-plugins` | Load project JavaScript with full process access |

In a trusted interactive session the agent can ask before editing.
Interactive mode requires terminals on stdin and stderr with `--json` off.
Piped runs, JSON runs and ACP need `--allow-write` for edits.
An unanswered approval is denied.
Flags cannot override a stricter session policy.
Model calls still send context to the provider even when network tools are disabled.
See [security and trust](../architecture/security) for the effective limits.

## Continue work

Run `comonad session list --json` and replace `SESSION_ID` with the `id` of a saved chat in this workspace.

| State | Next action |
| --- | --- |
| `suspended: false` | Reopen with `comonad chat --session SESSION_ID` or send a new prompt with `comonad run --session SESSION_ID --json "What remains?"` |
| `suspended: true` | Inspect the previous outcome first. To continue, run `comonad session resume SESSION_ID` without a new prompt |
| Another client holds the session | Close that client and reopen the chat. See [ownership](../architecture/harness#single-writer) |

Use `/new` for a draft, `/fork` to branch, `/context` to inspect context, `/resume` to continue a pause and `/exit` to leave `chat`.
Press Ctrl+C to cancel.

Without a prompt, `session resume` opens a terminal chat or returns the last assistant reply in noninteractive mode for a settled turn.
For a suspended turn it **retries work** even with `--json`.
An earlier request may already have reached the provider.

## Use the browser client

`comonad web` serves a local browser client from the same Node process.
It takes the same workspace, trust and `--allow-*` flags as `chat`.

```sh
comonad web --no-open
```

The terminal prints one login URL on stdout; open it in a browser.
That URL carries a per-launch token, so treat it like a password.
The listener binds `127.0.0.1` on an OS-assigned port and `--host` accepts only a loopback address literal.
`--tls-cert` and `--tls-key` serve the same routes over HTTPS; `--trusted-host` admits a reverse-proxy authority.

The page reads sessions, sends prompts, stops or resumes a turn.
Approvals, questions, trust and provider keys stay in this terminal:
the page cannot answer a tool approval, and without a terminal an approval is denied.
Closing the browser does not stop a turn; the Node process owns it.
See [web client and app server](../architecture/web) for the fence, cookies and events.

## Read JSON Lines

`comonad run --json` writes one event per line on stdout and diagnostics on stderr.
A prompt can also arrive on stdin, for example `printf '%s\n' 'Summarize this directory' | comonad run --json`.
The CLI trims piped prompts and limits them to 1 MiB.
Each event carries `version: 1`, `sessionId`, `turnId` and `type`.
The list commands return a single JSON array.

| Event | Fields for consumers |
| --- | --- |
| `start` | Save the session ID for future turns and group events by turn ID |
| `delta`, `notice` | `text` contains a reply fragment or a separate notice |
| `tool` | `callId`, `name`, `state` and optional denial `reason` |
| `approval`, `question` | `tools` and `decision`, or `question` and `answered` |
| `end` | One final `status`, `exitCode`, `text` and, for a pause, `outcome` |

| Exit | Meaning |
| --- | --- |
| 0 | Completed |
| 1 | Failed |
| 2 | Invalid invocation, possibly before a turn starts |
| 3 | Tool access denied |
| 4 | Paused, inspect `outcome` before resuming |
| 130 | Cancelled |

### Check a turn in Python

The example reads events as they arrive, prints the final text once and propagates the exit code.
If the pipe closes without an `end` event, check the saved session before retrying.

```python
import json
import subprocess
import sys

p = subprocess.Popen(
    ["comonad", "run", "--json", "Summarize this project."],
    stdout=subprocess.PIPE, text=True, encoding="utf-8",
)
end = None
for line in p.stdout:
    event = json.loads(line)
    if event["version"] != 1 or end is not None:
        raise ValueError("Unexpected event after end or unsupported version")
    if event["type"] == "end":
        end = event

code = p.wait()
if end is None or end["exitCode"] != code:
    sys.exit(f"Incomplete turn or invalid invocation (exit {code})")
print(end["text"], file=sys.stderr if code else sys.stdout)
if code == 4:
    print(end["sessionId"], end.get("outcome"), file=sys.stderr)
sys.exit(code)
```

## Install the PDF reader

```sh
comonad plugin list
comonad plugin install comonad-plugin-pdf
comonad plugin list --json
```

The CLI manages bundled IDs under `~/.comonad/state/extensions/`.
The PDF reader requires the reference service and is optional.
Run `comonad plugin uninstall comonad-plugin-pdf` to remove the CLI copy.
Formula rendering requires the editor's chat webview.

## Use a model on the SSH client

Install both CLI commands locally and `comonad` on the remote POSIX host.
Configure a local provider and verify the SSH host key first.
The server must permit reverse forwarding restricted to loopback with `GatewayPorts no` or `clientspecified`.

```sh
comonad-ssh --cwd /srv/project build-host -- --model local/lab:example --json "Summarize the project"
```

Replace `build-host` with your OpenSSH alias and `/srv/project` with an absolute path on that host.
The wrapper starts one local model service and one remote `run`.
Put `--local PATH` or `--remote PATH` before the hostname if either executable is outside the login PATH.
Options after `--` belong to the remote CLI.
`local/` selects the client-side provider while the session, tools and project trust stay on the remote host.
The prompt may appear in process listings, so keep secrets out of command arguments.
See [hosts and transport](../architecture/hosts-and-transport) for credential flow.

If the connection breaks after dispatch, inspect the `end` event and remote history first.
An unknown outcome can mean the previous request was already billed.
To deliberately retry a paused turn, repeat the workspace and the permission flags you still need.

```sh
comonad-ssh --cwd /srv/project --resume SESSION_ID build-host -- --json
```

## Diagnose a failed run

| Symptom | First check |
| --- | --- |
| `Command not found` | Run `command -v comonad` in the launching shell and check its `PATH` |
| Empty model list | Check `config show` for the intended profile and workspace. Comonad Local uses a separate configuration |
| Model listed but the first turn fails | Check the URL, model ID and whether the process receives the configured key variable. Keep the value out of logs |
| `Chat requires a terminal` | Use `run --json` with a prompt or pipe for automation |
| Shell tools missing | Check trust, `--allow-shell`, session policy and OS sandbox support |
| No saved sessions | Check the working directory and `COMONAD_HOME`. VS Code and CLI have separate histories |

See [troubleshooting](/guide/troubleshooting) for more checks.
