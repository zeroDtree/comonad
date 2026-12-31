# Remote and containers

To edit a project on a server while calling a model from your laptop, open the project in a remote VS Code window and select a `local/…` model.
The workspace extension runs tools on the server.
The local extension connects to the model from the computer displaying VS Code.

For a terminal-only SSH session, use [the CLI's SSH model bridge](/guide/cli#use-a-model-on-the-ssh-client).
It has a different setup from a VS Code remote window.

## Choose where requests run

Install **Comonad Extension Pack** (`zeroDtree.comonad-extension-pack`).
In the Extensions view, check the installation locations after opening a Remote SSH, WSL or Dev Container window.

| Location | Extension | Owns |
| --- | --- | --- |
| Workspace host | `zeroDtree.comonad` (`workspace`) | Agent, tools, sessions and providers configured in the workspace extension |
| Your computer | `zeroDtree.comonad-local` (`ui`) | Optional local providers, their credentials and their model connections |

For workspace providers alone, the workspace extension is sufficient.
Comonad merges the available catalogs into one menu.

| Example in the model menu | Request origin |
| --- | --- |
| `local/custom:qwen3` | Computer displaying VS Code |
| `remote/deepseek:deepseek-chat` | Machine running the workspace extension |
| `deepseek:deepseek-chat` | Same as the explicit `remote/` reference |
| `auto` | A local model with a key, then the first local entry, then the workspace host if there are no local entries |

The IDs are examples.
Select a model that exists in your [provider configuration](/guide/models).
Choose an explicit model when credentials or network access depend on a particular machine.

## No tunnel required

Suppose an OpenAI-compatible server listens on `http://127.0.0.1:3425/v1` on your laptop.

1. Run **Comonad Local: Open Model Settings** on the computer displaying VS Code.
2. Configure the endpoint, select or enter a model ID and save.
3. In the remote chat, select the matching `local/…` model.
   Send a short prompt to confirm it works.

The local extension resolves `127.0.0.1` on the laptop.
This path needs no SSH `RemoteForward`.
If you configure the same URL on the workspace host, it points at that host's own loopback interface.
Use a URL reachable from there for a workspace provider.

## Credentials

| Provider | Configuration | Credentials |
| --- | --- | --- |
| Local | `~/.comonad-local/settings.json` on the client | Local extension's `SecretStorage` or local environment |
| Workspace host | `~/.comonad/settings.json` on that host and trusted workspace settings | Workspace extension's `SecretStorage` or that host's environment |

**Settings → Models → Local providers** shows local rows and key status.
Select a row to edit it in the local extension.
A provider's **Default model** applies to a bare provider ID and still allows other models.

Provider keys stay with the extension that resolves them.
The bridge transfers the model reference, messages, tool definitions and options.
The local extension then sends model inputs to the configured endpoint.
A local connection can still send code and conversation history to an external API.
Check [background model routes](/guide/models#route-background-requests) as well.

## Local bridge

After sleep, a long idle period or a host restart, the next call attempts to reconnect.
If **Models** reports a disconnect, select **Reconnect** or run **Comonad: Reconnect Local Model Host**.
Comonad keeps the last known rows and marks them stale until a successful refresh.
An explicitly selected local model continues to require the local bridge in VS Code.

Saving or deleting a local provider, changing a key or editing its settings file notifies the open workspace extension.
The notification refreshes only the local catalog.
The panels can reuse recent results for 60 seconds.
Use **Refresh** if an edit has not appeared.

If a turn pauses with **Outcome unknown**, the provider may have received the request.
Check the earlier output before choosing **Retry request…**.
Repeating it may incur another charge.
See [recovery](/architecture/migration) and [troubleshooting](/guide/troubleshooting).

## Sandboxing

The workspace host determines the available shell isolation.
Linux uses `bwrap` and macOS uses `sandbox-exec`.
Check `/status` in the remote window.
If it shows **no OS sandbox**, VS Code offers only **No sandbox** as an effective choice.
Read-only and test shells still require OS isolation.
See [Safety](/guide/safety#no-os-sandbox) before enabling command tools.

## Everything else is remote

Sessions, decision logs and file journals live in the workspace extension's global storage.
Hooks and MCP servers run on the workspace host.
Switching to a local model leaves these locations unchanged.

In a multi-root window, the first folder supplies the default working directory.
Change `workingDirectory` in Comonad settings, `~/.comonad/settings.json` or the trusted project's `.comonad/settings.json`.
Check the active folder before asking for edits.

## Next

- [Models](/guide/models) covers presets, API formats and credentials.
- [Hosts and transport](/architecture/hosts-and-transport) describes how model requests cross the bridge.
- [Settings](/reference/settings) lists working directory, sandbox and provider options.
