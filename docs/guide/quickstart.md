# Your first chat

Use a small project that you know well.
By the end of this guide you will have checked a model connection, asked a question about a file and reviewed a change.

Comonad sends prompts and relevant context to your configured model provider.
Choose a provider and a project that you can use together.
If you work in a terminal, follow [the CLI walkthrough](./cli) instead.
For another editor, see [ACP setup](../architecture/acp).

## 1. Install the extensions

In VS Code 1.137 or later, search for [Comonad Extension Pack](https://marketplace.visualstudio.com/items?itemName=zeroDtree.comonad-extension-pack) or run this command.

```sh
code --install-extension zeroDtree.comonad-extension-pack
```

Open a folder and look for **Comonad: Open Chat** in the Command Palette.
For the exact behavior in this checkout, [build both extensions](../development) from the same revision.
The Marketplace release can differ.

## 2. Connect a model

Run **Comonad: Configure Model Provider**.
Choose the machine that should send requests to the model server.

| Where can you reach the model? | Choose | Where the key is used |
| --- | --- | --- |
| The machine that hosts your project | **Workspace extension** or **Workspace host** | The extension host beside your files |
| Your computer, including a server on your laptop during Remote SSH | **Comonad Local** | The machine displaying VS Code |

For a workspace provider, check the wizard's save scope.
To pick it yourself, use **Comonad: Open Settings → Models**, select **User** or a trusted **Workspace**, then **Add provider…**.
Choose a preset or a compatible endpoint, check the base URL and configure its key.
Select the provider's default model.
Enter its exact ID if the server does not supply a model list.

If you choose **Comonad Local**, save the endpoint in the local settings tab before selecting **Set key**.
See [remote workspaces](./remote) for a complete example.

## 3. Check the connection

Open **Comonad: Open Chat** (`Cmd+Alt+C` on macOS or `Ctrl+Alt+C` on Windows and Linux).
Check the model in the composer.
If you saved only the provider, choose its model explicitly.

Select **Chat** and ask a question that needs no tools.

> Reply with one word, ready.

A reply verifies the chat request.
A successful model listing alone only verifies the listing endpoint.
If you see a setup action, follow [the connection checks](./troubleshooting#connection) and send the draft again yourself.

## 4. Read one file

Switch to **Read**.
Type `@`, search for an existing file and select it.
Try this prompt with the file attached.

> Summarize this file in three sentences. Point to the line that best explains its purpose.

Check the answer against the file.
If a tool asks for approval, inspect the arguments for every numbered call before allowing the group.

## 5. Review an edit

Switch to **Edit** in a project where you can make a small change.
Select a documentation file with `@` and ask for a narrow edit.

> Use the file editing tool to clarify the first paragraph. Preserve all examples and skip shell commands.

When a file tool changes the file, open **Review** above the composer.
Inspect the diff and choose **Keep** or **Undo**.
File edits can already be on disk while they await review.
Shell writes are outside this journal and need a separate check.
See [review and undo](./checkpoints) and [tool permissions](./safety).

## Continue later

Use **Comonad: New Session** to start another chat and **Comonad: Recent Chats** to find the first one.
A blank draft enters history after its first message.
Save important unsent text before closing the view or reloading VS Code.

Next, [change one chat's model](./models), [search and fork conversations](./chat) or [use a project skill](./skills).
