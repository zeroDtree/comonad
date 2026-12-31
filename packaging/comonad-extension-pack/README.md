# Comonad Extension Pack

Install [Comonad Agent](https://marketplace.visualstudio.com/items?itemName=zeroDtree.comonad) and [Comonad Local Model Host](https://marketplace.visualstudio.com/items?itemName=zeroDtree.comonad-local) together in VS Code 1.137 or later.

```sh
code --install-extension zeroDtree.comonad-extension-pack
```

## Start a chat

1. Open your project and run **Comonad: Configure Model Provider**.
   Choose the machine that can reach the model server, configure the endpoint and credentials, then select your model.
2. Run **Comonad: Open Chat** and check the model shown in the composer.
   Comonad sends your prompt and relevant context to that provider.
3. Start in **Read** mode and ask which files define the project's tests.
   Switch to **Edit** to request a change and use **Review** to inspect file edits.

## Where each extension runs

| Extension | Runs on | Handles |
| --- | --- | --- |
| `zeroDtree.comonad` | The workspace host | Chat, tools, file review and workspace provider requests |
| `zeroDtree.comonad-local` | The computer displaying VS Code | Local provider settings, credentials and model requests |

Both hosts can be the same computer.
In Remote SSH, WSL or a Dev Container, choose a model under **Local** to send model traffic from your computer while tools run beside the files.
The extensions communicate through VS Code without a separate SSH tunnel.

If you built the extensions yourself, install the two matching VSIX files directly.
The pack lists extension IDs and does not embed their code.
For a missing local model, run **Comonad Local: Show Status** and **Comonad: Reconnect Local Model Host**.

[Documentation](https://blog.zerodtree.com/comonad-vscode-extension/) · [中文文档](https://blog.zerodtree.com/comonad-vscode-extension/zh/) · [Source](https://github.com/zeroDtree/comonad)
