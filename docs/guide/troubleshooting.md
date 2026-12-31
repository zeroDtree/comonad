# Troubleshooting

Check which machine owns the failing step.
For a remote project, the workspace host runs file tools, while a `local/…` model connects from the computer displaying VS Code.
Terminal and ACP clients share a separate session store from VS Code.

## The chat command is missing

1. Open a folder in VS Code 1.137 or later.
   Search the Command Palette for **Comonad: Open Chat**.
2. In Extensions, check that **Comonad Agent** is enabled for this workspace.
   In a remote window, check the remote extension list.
   **Comonad Local Model Host** alone supplies model access.
3. After a local upgrade, confirm both VSIX files came from the same build.
   Save unsent text and let running work finish before **Developer: Reload Window**.

If the command still fails, inspect **View → Output** and the extension host log for the activation error.
See [install and rollback](../architecture/migration).

## A model is missing or fails to reply {#connection}

| What you see | What to check |
| --- | --- |
| **Configure model** | Add a provider under [Models](./models). Saving a provider can leave the current selection unchanged. |
| **Set key** or **Set local key** | Check the host and URL. Save or revert a changed URL before managing credentials. Check environment variables on the machine sending the request. |
| **Reconnect** | Run **Comonad Local: Show Status** on the client, then **Comonad: Reconnect Local Model Host** in the workspace. |
| No suggestions | Use **Refresh** or **List models** on the appropriate host. Enter the provider's exact model ID if the endpoint lacks a listing API. |
| The model is listed but the turn fails | Check the API format, model access and base URL. Try a short **Chat** turn without attachments. Listing and inference can have different permissions. |
| The wrong model is selected | Check the chat override, the **User** and **Workspace** defaults, and the provider's default model. Select an explicit host and model to test. |

In Remote SSH, `127.0.0.1` belongs to the machine making the request.
For a server on your laptop, follow [local provider setup](./remote).

## A request paused after a disconnect

Read the message above **Retry request**.
If the outcome is unknown, the provider may have processed the request.
Check the transcript, changed files and any provider usage record before retrying.
A retry can incur a second charge.
For interrupted approvals, use **Review calls** to inspect the pending actions.

## A tool was denied or an edit is missing

- Use `/status` to check the current mode and `/audit <call_id>` to inspect a particular decision.
  An allow rule cannot grant a capability outside the host's limits.
  See [permissions](./safety) and [decision records](./audit).
- Check **Review** for changes made by file tools.
  Inspect the actual working tree for shell writes.
  In a Git project, `git status --short` includes untracked paths that a plain `git diff` can miss.
- If the file changed elsewhere, compare it with the [reviewed version](./checkpoints) before undoing anything.

## History looks empty

Use **Comonad: Recent Chats → All workspaces** and search a distinctive phrase.
A blank chat is absent until its first message.
Confirm the VS Code profile and local or remote host.
For terminal sessions, run `comonad session list --json` from the original project.
Keep the session files intact if you suspect a storage issue.
See [state locations and recovery](../architecture/migration).

## The CLI fails before sending

Run these checks from the intended working directory.

```sh
comonad --version
comonad config show
comonad model list
```

Verify the settings file, trust state and model selection.
A CLI process cannot read the editor's SecretStorage.
Use a prompt argument or pipe text into `comonad run --json`.
For exit codes, shell requirements and SSH bridge errors, see [the CLI guide](./cli).

## Report a reproducible problem

Record the exact command, expected result, observed result, build or commit, operating system and local or remote setup.
For [slow responses](./performance), time the click, acknowledgement and first reply separately.
Remove credentials, private URLs, prompts, file contents and personal paths from logs before sharing.
