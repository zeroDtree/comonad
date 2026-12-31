# Models

Comonad starts with no configured providers. The **workspace extension** runs remote models
where the workspace is open. **Comonad Local** runs local models on the computer displaying
VS Code. The chat menu combines both catalogs.

## Add a provider

1. Open **Settings → Models**, choose **User** or a trusted **Workspace**, then click **Add provider…**.
   From chat, **Configure model** or **Model → Configure a provider…** starts the same wizard.
   You can also run **Comonad: Configure Model Provider**.
2. Choose where requests should run. **Comonad Local** opens [local settings](#local-bridge).
   For the workspace host, check the save scope in the title and pick a preset or a custom
   OpenAI Chat Completions, Anthropic Messages or Gemini endpoint.
3. Check the provider ID and base URL. Enter a key in the password prompt, use a configured
   environment variable or leave the key for later. Choose the provider's **Default model**.
   If listing fails, enter its model ID manually. The default applies when you select just the
   provider ID. Other models remain available.
4. Confirm how to use the model. **Save provider only** keeps the selected model, though
   `auto` may pick the new provider. **Use only in this chat**, when offered, sets a chat
   override. **Set as the User default** or **Set as the Workspace default** changes the default
   for chats inheriting that setting. The provider itself goes in the file named in the wizard.
5. Open **Comonad: Open Chat** (`Cmd+Alt+C` / `Ctrl+Alt+C`). Check the selection and send a prompt.
   Fetching a catalog alone does not test a chat request.

## Edit a provider or key

Open a provider row in **Settings → Models**. Check the host, scope and endpoint before using
**Set key** or **Forget key**. Save or discard any URL change first. Canceling the password
prompt or leaving it empty keeps the previous key. Confirming **Forget key** affects providers
sharing that endpoint and scope. A key from another source may still be available.

Use **Refresh** to update the model list. **Advanced · Provider JSON and status** shows the
selected layer's JSON and the status of effective providers. For background work such as
summarization, select the provider and model for that route, then click **Save routing**.
An unset route follows the chat model.

## Presets

| Preset | Base URL | Key |
| --- | --- | --- |
| DeepSeek | `https://api.deepseek.com` | `DEEPSEEK_API_KEY` |
| OpenAI | `https://api.openai.com/v1` | saved in the setup flow |
| Anthropic | `https://api.anthropic.com` | saved in the setup flow |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta` | `GEMINI_API_KEY` / `GOOGLE_API_KEY` |
| OpenRouter | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` |
| GLM (Zhipu) | `https://open.bigmodel.cn/api/paas/v4` | `ZAI_API_KEY` / `ZHIPUAI_API_KEY` / `GLM_API_KEY` |
| Kimi (Moonshot) | `https://api.moonshot.cn/v1` | `MOONSHOT_API_KEY` / `KIMI_API_KEY` |
| MiMo (Xiaomi) | `https://api.xiaomimimo.com/v1` | `MIMO_API_KEY` |
| Qwen (DashScope) | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `DASHSCOPE_API_KEY` |
| OpenCode Go | `https://opencode.ai` | `OPENCODE_API_KEY` |
| Custom | any compatible base URL | saved in the setup flow |

Notes that the table does not carry:

- Kimi's international base is `https://api.moonshot.ai/v1`. Keys are site-specific.
- MiMo Token Plan uses a regional base; override `base` on the entry.
- Qwen also accepts a workspace-specific regional base.
- OpenRouter model ids contain slashes and may contain `:` suffixes.
- GLM-5.3 and GLM-5.4 always think. When `/models` cannot answer, the built-in catalog is used.
- OpenAI and Anthropic have no default `keyEnv`. In the wizard, enter your own variable names or save a key in VS Code.

Settings keys for providers are listed in [Settings](/reference/settings#model).

## Wires

A **wire** is an API family: OpenAI Chat Completions, Anthropic Messages, or Gemini.
One origin may speak several wires.
The model catalog names each model's family, and that family selects the wire.

OpenCode Go sends `claude-*` through the Anthropic Messages API and `deepseek-*` through Chat Completions.
A model whose family the provider does not declare is hidden from the menu and refused with a clear error.

`"wire"` on a provider entry pins one wire for a custom gateway.
`"timeouts"` overrides the connect, idle and progress clocks.
A silent stream then fails with `timeout` naming the phase.

Window, output cap and thinking rungs are folded field by field: entry override, then the endpoint listing, then the provider's built-in table.
See [Settings](/reference/settings#where-a-model-s-facts-come-from).

## Local and remote refs

| Ref | Where the request runs |
| --- | --- |
| `local/<provider>[:<model>]` | Your computer, through Comonad Local Model Host |
| `remote/<provider>[:<model>]` | The workspace host |
| a bare `provider[:model]` | The remote host |
| `auto` | Prefers a local model with a key, then the first local model. With no local models it uses the workspace host |

With no providers, `auto` is not runnable.

Remote provider keys live in the workspace extension's `SecretStorage`.
`keyEnv` reads the environment of the host that owns the provider.
Local provider keys live in the local extension's `SecretStorage`.
The remote extension sends model refs, messages, tools and options.
The local host resolves its own provider, endpoint and key.

Local providers live in `~/.comonad-local/settings.json`.
They do not appear in the remote `~/.comonad/settings.json`.
See [Remote and containers](/guide/remote).

## Local bridge

Choose a local row under **Settings → Models → Local providers** to edit it, or run
**Comonad Local: Open Model Settings**. Enter environment variable names in priority order,
separated by commas. **List models** fetches suggestions. Press `↑` or `↓` and `Enter` to choose
one, or enter an ID manually. Save before closing the local tab. If a save fails, correct the
highlighted fields and retry with the draft still open.

A local selection stays local. If Comonad Local is missing or incompatible, chat offers
**Find extension** or **Check for updates**. After sleep or a host restart, the next model
call attempts to reconnect.

If the Models page reports a disconnect:

- **Reconnect** on that page, or
- **Comonad: Reconnect Local Model Host** from the command palette.

A disconnect does not delete local model rows.
They stay visible, marked stale, and become usable again after the reconnect.

Saving or deleting in **Comonad Local: Model Settings**, setting or forgetting a key, or hand-editing `~/.comonad-local/settings.json` notifies an open remote window.
The remote side re-reads only the local catalog.
The 60-second refresh and the Models **Refresh** button remain the fallback when a notification cannot be delivered.

## Bundled plugins

Markdown math (KaTeX) ships with Comonad and is installed by default on first run.
Disable or uninstall it in **Settings → Plugins**.
The decision is remembered.

PDF documents stays opt-in.
Install it from **Settings → Plugins → Install… → PDF documents**.

## Next

- [Chat](/guide/chat) — the model menu and session picks
- [Remote and containers](/guide/remote) — which extension owns which host
- [Settings](/reference/settings) — `model`, `providers`, `modelRoutes`
