# Models

Use **Comonad: Configure Model Provider** to connect your first model in VS Code.
A new installation has no provider configured.
For the terminal, follow [CLI setup](/guide/cli).

Three choices determine where a prompt goes.

| Choice | What it controls |
| --- | --- |
| Host | Which machine connects to the endpoint and supplies credentials |
| Provider | The endpoint, API format and default model ID for that connection |
| Chat model | Which provider and model receive the next prompt |

## Add a provider

1. Open **Comonad: Open Settings → Models**, choose **User** or a trusted **Workspace** and select **Add provider…**.
   The chat actions **Configure model** and **Model → Configure a provider…** open the same wizard.
2. Choose the machine that can reach your endpoint.
   **Comonad Local** opens [local settings](#local-bridge).
   For the workspace host, verify the save scope in the wizard title and select a [preset](#presets) or a custom endpoint.
3. Check the provider ID and base URL before supplying a key.
   Use the password prompt, configure an environment variable or leave the key for later.
   The wizard can use the key to fetch model suggestions before saving.
4. Choose the provider's **Default model**.
   If the list is unavailable, enter an exact model ID from your provider.
   This default applies to a bare provider ID and leaves other models available.
5. Decide which chats should use the model.

| Choice in the workspace wizard | Result |
| --- | --- |
| **Save provider only** | Keeps the selection. `auto` may pick the new provider. |
| **Use only in this chat** (when available) | Overrides the model in the current chat. |
| **Set as the User default** or **Set as the Workspace default** | Changes the default for chats that inherit it. |

The provider goes into the file shown by the wizard even if you only select the model for one chat.
Open **Comonad: Open Chat**, check the model shown in the composer and send a short prompt such as “Reply with OK.”
A successful catalog lookup only verifies that the endpoint returned a list.

## Edit a provider or key

Open the provider row in **Settings → Models**.
Check the host, settings scope and endpoint before choosing **Set key** or **Forget key**.
Save or discard URL edits first.
Canceling the password prompt or leaving it blank keeps the previous key.
Forgetting a stored key affects providers sharing that endpoint and scope.
An environment variable or another credential source can still supply a key.

Use **Refresh** to request a new list after a provider change.
**Advanced · Provider JSON and status** shows the selected layer's JSON alongside the effective provider status.
If the list fails, verify the endpoint and the exact model ID before switching providers.
See [Troubleshooting](/guide/troubleshooting) for connection problems.

### Route background requests

Under **Models**, pick a provider and model for a route and choose **Save routing**.
Unset routes follow the chat model.
For example, `modelRoutes.compaction` handles summaries and `modelRoutes.dangerReview` handles [command reviews](/guide/safety#dangerous-commands).
Check each destination before sending project context or command text to a different service.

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

### Endpoint differences

- Kimi's international base is `https://api.moonshot.ai/v1`. Keys are site-specific.
- MiMo Token Plan uses a regional base. Override `base` on the entry.
- Qwen also accepts a workspace-specific regional base.
- OpenRouter model ids contain slashes and may contain `:` suffixes.
- For GLM-5.3 and GLM-5.4, Comonad maps Off to the lowest supported reasoning level. When `/models` cannot answer, the built-in catalog is used.
- OpenAI and Anthropic have no default `keyEnv`. In the wizard, enter your own variable names or save a key in VS Code.

Settings keys for providers are listed in [Settings](/reference/settings#model).

## Wires

A wire is the API format used to send a request.
For a custom endpoint, match `wire` to the API it implements.
Comonad supports OpenAI Chat Completions, Anthropic Messages and Gemini.

Some gateways serve multiple API formats from one origin.
For example, OpenCode Go routes `claude-*` through Anthropic Messages and `deepseek-*` through Chat Completions.
The provider's catalog identifies each model's family.
Comonad hides and rejects models whose family it cannot route.
Set `wire` on a provider entry to pin one format for a custom gateway.

Use `timeouts` to override the connect, idle and progress limits.
A `timeout` identifies the phase that expired.
For context window, output limit and reasoning levels, an entry override wins over the endpoint listing, which wins over the built-in table.
See [model metadata](/reference/settings#where-a-model-s-facts-come-from).

## Local and remote refs

| Ref | Where the request runs |
| --- | --- |
| `local/<provider>[:<model>]` | Your computer, through Comonad Local Model Host |
| `remote/<provider>[:<model>]` | The workspace host |
| A bare `provider[:model]` | The workspace host, including in a local window |
| `auto` | Prefers a local model with a key, then the first local model. With no local models it uses the workspace host |

Pin a `local/…` or `remote/…` model when the destination matters.
With no providers, `auto` cannot send a request.
Comonad Local reads `~/.comonad-local/settings.json` on the client.
The workspace extension reads its own [settings layers](/reference/settings).
Each extension uses its own VS Code `SecretStorage` and reads `keyEnv` from its own environment.
See [Remote and containers](/guide/remote) for examples.

## Local bridge

1. Run **Comonad Local: Open Model Settings**, or select a row under **Settings → Models → Local providers**.
2. Enter environment variable names in priority order, separated by commas.
   **List models** fetches suggestions.
   Use the arrow keys and `Enter` to select one, or enter an ID manually.
3. Save before closing the tab.
   If the save fails, fix the highlighted fields and retry while the draft is open.

A selected local model stays local when the bridge disconnects.
The chat offers **Find extension** if the host is missing or **Check for updates** if it is incompatible.
For stale rows after sleep or a restart, use [Reconnect](/guide/remote#local-bridge).

## Bundled plugins

Markdown math (KaTeX) ships with Comonad and is installed by default on first run.
Disable or uninstall it in **Settings → Plugins**.
The decision is remembered.

The **PDF documents** plugin is optional.
Install it from **Settings → Plugins → Install… → PDF documents**.

## Next

- [Chat](/guide/chat) — the model menu and session picks
- [Remote and containers](/guide/remote) — which extension owns which host
- [Settings](/reference/settings) — `model`, `providers`, `modelRoutes`
