# Comonad Local Model Host

Use this extension to reach a server on your laptop from a remote VS Code workspace.
The [Comonad Extension Pack](https://marketplace.visualstudio.com/items?itemName=zeroDtree.comonad-extension-pack) installs both extensions.
**Comonad Agent** runs tools beside your files.
**Comonad Local Model Host** sends model requests from the computer displaying VS Code.
Prompts and replies cross the VS Code connection.

## Connect a local provider

1. Run **Comonad Local: Open Model Settings** and select **Add provider**.
2. Enter an ID such as `lab`, select a preset or protocol, check the **Base URL** from this computer and click **Save**.
3. Select **Set key** for VS Code SecretStorage, or enter environment variable names separated by commas and choose the preferred key source.
   Save any configuration changes.
4. Use **List models** to fetch suggestions without sending a chat.
   Pick a **Default model** or type an ID and save.
   The default applies when the model ID is omitted.
5. Run **Comonad: Open Chat** and choose the model under **Local**.
   Provider `lab` and model `example` appear as `local/lab:example`.

## Troubleshoot the connection

| Symptom | Check |
| --- | --- |
| No local models | Run **Comonad Local: Show Status** to check activation and provider count. Then run **Comonad: Reconnect Local Model Host** in the workspace window. |
| Key controls unavailable | Save the provider first. After editing its URL, save or use **Revert URL**. |
| An environment key is missing | Check the preferred key source and the environment of the local VS Code process. |
| Configuration changed on disk | Copy important edits before reloading. Save before closing the tab or reloading VS Code. |

Local providers sharing an endpoint share its stored key.
Canceling the password prompt or leaving it blank preserves the stored key.
**Forget key** removes it after confirmation.
An environment variable can still supply a credential.

The local configuration file is `~/.comonad-local/settings.json`.
Workspace settings and CLI credentials are separate.
See the [model guide](https://blog.zerodtree.com/comonad-vscode-extension/guide/models.html) and [source repository](https://github.com/zeroDtree/comonad).
