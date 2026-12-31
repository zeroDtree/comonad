# Comonad Local Model Host

This is the local companion extension for Comonad.
It runs on the machine that shows the VS Code window (`extensionKind: ui`) and owns local model providers.

- Provider configuration: `~/.comonad-local/settings.json`
- API keys: this extension's VS Code `SecretStorage`
- Model HTTP/SSE: sent from this machine
- Remote `comonad` calls it through `comonad.local.rpc` using `model.*` methods

Use **Comonad Local: Open Model Settings** to add, edit, probe and delete local providers, and **Set Model API Key** to store a key locally.
Reopening the command reuses the same tab. Switching providers, adding one or reloading prompts you to save, discard or keep editing. Save before closing the tab or reloading VS Code. Drafts stay in the open editor and are never written to webview preferences.

Save or revert a changed URL before managing credentials. Providers at the same endpoint share one stored key. Canceling the password prompt or leaving it blank keeps that key. **Forget key** removes it after confirmation. To try several environment variables in order, enter their names separated by commas.

**List models** fetches the catalog without sending a chat request. You can enter a model ID manually if listing fails. Use the arrow keys and Enter to choose a suggestion, or Escape to close the list.
The **Default model** field is used when a provider is selected without an explicit model; it does not hide the provider's other models.
The remote model menu shows these providers as `local/<provider>:<model>`.
Remote providers use `remote/<provider>` or their legacy unscoped id.

The recommended install is the **Comonad Extension Pack** (`zeroDtree.comonad-extension-pack`), which installs both halves.
Install this extension on the client when a remote window should keep keys and model traffic on your computer.
The workspace extension `zeroDtree.comonad` still has to be installed on the remote.

See the [main README](https://github.com/zeroDtree/comonad-vscode-extension#readme) and the [Models guide](https://blog.zerodtree.com/comonad-vscode-extension/guide/models.html).
