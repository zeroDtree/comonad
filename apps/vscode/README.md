<div align="center">

<a href="https://github.com/zeroDtree/comonad-vscode-extension"><img src="https://raw.githubusercontent.com/zeroDtree/comonad-vscode-extension/40cde0d6deaf7e2ea71e359f822395dea998da3c/packages/comonad/resources/icon.png" width="112" alt="Comonad"></a>

# Comonad

### A coding agent for VS Code and the terminal. Choose the model and control its tools.

It runs a tool loop against the provider you configure.
No provider is configured out of the box.

[![Marketplace version](https://img.shields.io/visual-studio-marketplace/v/zeroDtree.comonad-extension-pack?label=marketplace)](https://marketplace.visualstudio.com/items?itemName=zeroDtree.comonad-extension-pack)
[![CI](https://github.com/zeroDtree/comonad-vscode-extension/actions/workflows/ci.yml/badge.svg)](https://github.com/zeroDtree/comonad-vscode-extension/actions/workflows/ci.yml)
[![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.137-007ACC)](https://code.visualstudio.com/)
[![License](https://img.shields.io/badge/license-AGPL--3.0--only-blue)](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/LICENSE)

**[Docs](https://blog.zerodtree.com/comonad-vscode-extension/)** &nbsp;·&nbsp; **[Marketplace](https://marketplace.visualstudio.com/items?itemName=zeroDtree.comonad-extension-pack)** &nbsp;·&nbsp; **English** · [中文](https://blog.zerodtree.com/comonad-vscode-extension/zh/)

</div>

You add the model provider.
Work mode, tool approval and sandbox mode decide what a turn may do.
Bring your own model, keep explicit control over tools, or use a remote window and keep local-provider keys on your computer.

## Quick start

### 1 · Install

Search for **Comonad Extension Pack** in the Extensions view, or run:

```sh
code --install-extension zeroDtree.comonad-extension-pack
```

#### Build from source

Use Node.js 24, pnpm 11.9.0 and VS Code 1.137 or newer.
From the repository root, run the following commands.

```sh
pnpm install --frozen-lockfile
pnpm build
```

Press F5 to launch an Extension Development Host.
To install the locally built extensions, use the two VSIX files from the same build.

```sh
pnpm release:local
code --install-extension ./dist/release/comonad-1.3.1.vsix
code --install-extension ./dist/release/comonad-local-1.3.1.vsix
```

### 2 · Add a provider

Open **Settings → Models**.
Add a preset or a custom endpoint, then save the key.
See [Models](https://blog.zerodtree.com/comonad-vscode-extension/guide/models.html).

### 3 · Open chat

Run **Comonad: Open Chat** (`Cmd+Alt+C` / `Ctrl+Alt+C`).
Ask a question, or describe a change.
Approvals appear inline: **Allow once**, **Always allow**, or **Deny**.
Review pending files above the composer with **Keep**, **Undo**, or **Review**.

## Terminal and ACP

Use the CLI tarball from the same local build.
On macOS or Linux, install it under your home directory.

```sh
npm install --global --prefix "$HOME/.local" --ignore-scripts ./dist/release/comonad-cli-1.3.1.tgz
export PATH="$HOME/.local/bin:$PATH"
comonad --help
```

Configure a provider with `comonad config provider`.
Use `comonad chat` for a terminal session, `comonad run --json` for scripts or `comonad acp` for an editor client.
The CLI starts with an untrusted workspace and keeps its own history.
See `docs/guide/cli.md` and `docs/architecture/` in this checkout.

## How it fits together

```mermaid
flowchart LR
  UI["VS Code chat"] --> Agent["Harness<br/>graph + policy"]
  CLI["Terminal · ACP"] --> Agent
  Agent --> Local["Local ModelHost<br/>local extension · SSH"]
  Agent --> Remote["Runtime ModelHost<br/>workspace host"]
  Agent --> Tools["Tools<br/>files · shell · web · VS Code"]
  Tools --> Sandbox["OS sandbox<br/>sandbox-exec / bwrap"]
  Agent --> Journal["Change journal<br/>shadow store"]
  Journal --> Review["Keep / Undo / Review"]
```

## What it does

| Feature | What you get |
| --- | --- |
| [Models](https://blog.zerodtree.com/comonad-vscode-extension/guide/models.html) | A preset for a major API, or a custom endpoint on OpenAI Chat Completions, Anthropic Messages or Gemini |
| [Local and remote hosts](https://blog.zerodtree.com/comonad-vscode-extension/guide/remote.html) | Remote providers run on the workspace host; **Comonad Local Model Host** keeps local-provider keys and model HTTP on your computer |
| [Safety](https://blog.zerodtree.com/comonad-vscode-extension/guide/safety.html) | **Work mode**, **tool approval** and **sandbox mode** decide which tools exist, whether a call runs, and the read/write range |
| [Checkpoints and review](https://blog.zerodtree.com/comonad-vscode-extension/guide/checkpoints.html) | File-tool writes are journaled per file and reviewed with **Keep**, **Undo** or **Review**; shell writes are not journaled |
| [Decision trace](https://blog.zerodtree.com/comonad-vscode-extension/guide/audit.html) | `/audit <call_id>` reconstructs the decision path of one tool call |
| [Extending](https://blog.zerodtree.com/comonad-vscode-extension/guide/extend.html) | Cordis plugins, `SKILL.md` skills, orchestration and MCP |

## Documentation

The full guide is at **<https://blog.zerodtree.com/comonad-vscode-extension/>**.
The source lives in [`docs/`](https://github.com/zeroDtree/comonad-vscode-extension/tree/main/docs).

| Start | What it covers |
| --- | --- |
| [Chat](https://blog.zerodtree.com/comonad-vscode-extension/guide/chat.html) | Sessions, composer, transcript, tool cards, `@` references |
| [Models](https://blog.zerodtree.com/comonad-vscode-extension/guide/models.html) | Providers, wires, local and remote refs |
| [Safety](https://blog.zerodtree.com/comonad-vscode-extension/guide/safety.html) | Modes, approval policies, rules, sandboxing, secrets |
| [Decision trace](https://blog.zerodtree.com/comonad-vscode-extension/guide/audit.html) | `/audit <call_id>` and the record behind each tool call |
| [Context](https://blog.zerodtree.com/comonad-vscode-extension/guide/context.html) | Window budget and proactive compaction |
| [Graphs](https://blog.zerodtree.com/comonad-vscode-extension/guide/graphs.html) | The Mermaid turn loop |
| [Orchestration](https://blog.zerodtree.com/comonad-vscode-extension/guide/orchestration.html) | Task graph, 14 roles, delegation, acceptance |
| [Checkpoints and review](https://blog.zerodtree.com/comonad-vscode-extension/guide/checkpoints.html) | Journal, Keep/Undo, restore points |
| [Skills](https://blog.zerodtree.com/comonad-vscode-extension/guide/skills.html) | `SKILL.md` folders and `$name` mentions |
| [Extending](https://blog.zerodtree.com/comonad-vscode-extension/guide/extend.html) | Plugins, hooks, subagent roles, MCP |
| [Remote and containers](https://blog.zerodtree.com/comonad-vscode-extension/guide/remote.html) | Remote SSH, WSL and Dev Containers |
| [Reference](https://blog.zerodtree.com/comonad-vscode-extension/reference/commands.html) | Commands, tools and settings |

## Development

See [CONTRIBUTING.md](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/CONTRIBUTING.md) for setup, checks and documentation style.
See [CHANGELOG.md](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/CHANGELOG.md) for release notes.

## License

Comonad is licensed under **AGPL-3.0-only**.
See [LICENSE](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/LICENSE), [THIRD_PARTY_NOTICES.md](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/THIRD_PARTY_NOTICES.md) and [NOTICE](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/NOTICE).
