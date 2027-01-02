<div align="center">

<img src="https://blog.zerodtree.com/comonad/icon.png" width="80" height="80" alt="">

# Comonad

**A coding agent for VS Code and the terminal.**

[简体中文](README.zh-CN.md) · [Documentation](https://blog.zerodtree.com/comonad/) · [VS Code extension pack](https://marketplace.visualstudio.com/items?itemName=zeroDtree.comonad-extension-pack) · [Source](https://github.com/zeroDtree/comonad)

</div>

Ask Comonad to trace a bug across files, propose a fix, or run a focused test.
You choose the model, decide which tools it can use and review its edits.
Comonad sends prompts and relevant context to the provider you configure.
Connect a provider before sending your first request.

## Start in VS Code

Install the extension pack in VS Code 1.137 or later.

```sh
code --install-extension zeroDtree.comonad-extension-pack
```

1. Run **Comonad: Configure Model Provider** from the Command Palette.
   Choose where requests run, pick a preset or enter a compatible endpoint, then choose a model and configure credentials.
2. Open **Comonad: Open Chat** (`Cmd+Alt+C` on macOS, `Ctrl+Alt+C` on Windows or Linux).
   Choose **Read** for a first look around the project.
3. Try **“Trace one request from its entry point to the function that handles it. Cite the files and suggest a test.”**

Switch to **Edit** when you want changes.
An approval card lets you **Allow once** or **Deny** the listed calls.
When a rule is available, preview it before remembering it for this chat.
Use **Review** above the composer to inspect file-tool changes and **Keep** or **Undo** to resolve them.
Check shell edits separately with your version control system.

## Install the CLI

Use Node.js 24 on macOS or Linux. Download `comonad-cli-1.4.0.tgz` and `SHA256SUMS` from the same [GitHub release](https://github.com/zeroDtree/comonad/releases/latest) into an empty directory.
Run these commands there to verify the archive and install it under your home directory.

```sh
pkg=comonad-cli-1.4.0.tgz
grep -F "  $pkg" SHA256SUMS | shasum -a 256 -c - &&
  npm install --global --prefix "$HOME/.local" --ignore-scripts "./$pkg"
export PATH="$HOME/.local/bin:$PATH"
comonad --version
```

To build from source, run `pnpm install --frozen-lockfile` and `pnpm release:local` at the repository root with pnpm 11.9.0.
Then run the installation commands above in `dist/release/`.

Change to your project directory.
For an existing OpenAI Chat Completions server, replace the URL and model below.
Supply the key through `LOCAL_MODEL_KEY`.
Choose an unused provider ID. The first command replaces a matching user entry and selects its model.

```sh
comonad config provider lab http://127.0.0.1:8080/v1 --model example --key-env LOCAL_MODEL_KEY
comonad model list
comonad run --json "Which files define the test commands?"
comonad chat
```

`model list` reads local configuration.
The first turn tests the connection.
New workspaces start untrusted and `run` defaults to read-only access.

<details>
<summary>Install the matching VS Code build</summary>

From the repository root, install both VSIX files from the same local build.
Save drafts and finish running turns before reloading the window.

```sh
code --install-extension ./dist/release/comonad-1.4.0.vsix --force
code --install-extension ./dist/release/comonad-local-1.4.0.vsix --force
```

Run **Developer: Reload Window**.
For Remote SSH, WSL or a container, install **Comonad Agent** on the workspace host and **Comonad Local Model Host** on the client.

</details>

## Choose a workflow

| I want to… | Start here |
| --- | --- |
| Revisit or branch a conversation | **Comonad: Recent Chats** searches titles and messages. Switch to **All workspaces** or choose **Fork**. |
| Work remotely with a local key | Choose a **Comonad Local** provider. Model requests leave from your computer. Tools still run in the workspace. |
| Understand a tool decision | Inspect the call card, then run `/audit <call_id>` in chat to see the policy decision. |
| Automate a check | Use `comonad run --json "…"` and consume JSON Lines through the final `end` event. |
| Use Comonad in a browser | Run `comonad web` in the project and open the printed login URL. The page reads sessions and sends or stops turns; approvals, questions, trust and provider keys stay in the terminal. |
| Connect another editor | Configure an ACP v1 client to launch `comonad acp` over standard input and output. |

VS Code and the CLI share the agent runtime and can read the same user settings on one machine.
Their histories and secret stores are separate.
ACP uses the CLI's state.

## Documentation and development

Online guides · [Chat](https://blog.zerodtree.com/comonad/guide/chat.html) · [Models](https://blog.zerodtree.com/comonad/guide/models.html) · [Permissions](https://blog.zerodtree.com/comonad/guide/safety.html) · [File review](https://blog.zerodtree.com/comonad/guide/checkpoints.html) · [Remote workspaces](https://blog.zerodtree.com/comonad/guide/remote.html)

The guides for this checkout live in `docs/` and `docs/zh/`.
Run `cd docs && npm ci && npm run dev` for local search, examples and troubleshooting.
For editor development, run `pnpm build` at the repository root and press F5.
See `CONTRIBUTING.md` for checks and `CHANGELOG.md` for release history.

[AGPL-3.0-only](LICENSE) · Third-party attributions are in `NOTICE` and `THIRD_PARTY_NOTICES.md`.
