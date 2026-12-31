# Architecture overview

Comonad has two ways to run an agent.
The VS Code workspace extension and the CLI each create a Harness instance on the machine holding the workspace.
The local VS Code extension and `comonad model serve` can provide model access from a second machine.
File access, shell execution and review stay with the workspace.

```mermaid
flowchart TB
  Editor["VS Code workspace extension"] --> H["Harness"]
  Terminal["Terminal or ACP client"] --> CLI["CLI"]
  CLI --> H
  H --> Exec["Local execution, sandbox and journal"]
  H --> Runtime["Model host on workspace machine"]
  H --> Bridge["Model bridge client"]
  Bridge --> VS["VS Code command bridge"]
  Bridge --> SSH["SSH reverse forward"]
  VS --> UIHost["Local extension"]
  SSH --> ModelServe["CLI model service"]
  Runtime --> Model["Model runtime and provider adapters"]
  UIHost --> Model
  ModelServe --> Model
```

## Follow a request

Consider a chat in a Remote SSH window with `local/lab:example` selected.

1. The chat webview sends the draft to the workspace extension.
   The extension checks the target session and model again after asynchronous setup.
2. [Harness](./harness) opens the root session on the workspace machine, applies the current policy and assembles context.
3. The [model bridge](./hosts-and-transport) forwards the model request to Comonad Local on the computer displaying VS Code.
   That host resolves the provider key and issues the HTTP request.
4. Text and proposed tool calls return to the workspace.
   Harness checks tool access and requests approval where required.
   File-tool edits enter the workspace journal when checkpoints are enabled.
5. The workspace extension routes streamed updates to the visible chat and saves the conversation in its own store.

Selecting `remote/lab:example` moves step 3 to the workspace host.
Changing the model leaves the workspace, tool permissions and history location in place.
See [state locations](./migration#state-locations) before moving between applications.

## Owners

| Directory | Responsibility |
| --- | --- |
| `apps/vscode` | Workspace trust, editor state, UI, webviews, editor tools and command transport |
| `apps/vscode-local` | UI-side provider settings, SecretStorage and model RPC endpoint |
| `apps/cli` | Terminal, JSON Lines, ACP, local permissions and SSH adapter |
| `packages/harness` | Agent loop, sessions, policy, orchestration, tools, approvals and journal |
| `packages/model-host` | Model execution, stream events, redaction and RPC server |
| `packages/comonad-model` | Provider definitions, wire protocols, retries, timeouts and usage |
| `packages/protocol` | Versioned model RPC messages and shared limits |
| `plugins/math`, `plugins/pdf` | Independently built plugins with stable manifest IDs |
| `packaging/comonad-extension-pack` | VS Code extension pack referencing both extension IDs |

Applications compose the shared packages.
Imports between workspaces use the declared package entry points.
The browser bundle uses `@comonad/harness/browser` and presentation types in `apps/vscode/src/shared`.
See [Harness](./harness) for extension points and [development](/development) for the checks.

### Where to start reading

| Question | Entry points |
| --- | --- |
| Which services run in a turn? | `packages/harness/src/create-harness.ts`, `apps/vscode/src/app.ts` |
| Who sets the permission ceiling? | `apps/cli/src/host/node.ts`, `packages/harness/src/contracts/access.ts` |
| Who owns an update on screen? | `apps/vscode/src/ui/chat-panel.ts`, `apps/vscode/src/webview/chat.ts` |
| Which endpoint supplies a menu? | `packages/model-host/src/model-host.ts`, `packages/comonad-model/src/runtime/catalog.ts` |

## Choose an interface

| Task | Interface |
| --- | --- |
| Use editor buffers, diagnostics and inline review | VS Code workspace extension |
| Run one turn in a script | [`comonad run --json`](/guide/cli) |
| Hold a multi-turn terminal conversation | `comonad chat` |
| Connect another editor | [ACP v1 over stdio](./acp) |
| Keep a model credential on another host | [Command bridge or SSH](./hosts-and-transport) |

An ACP session and the terminal can use the same CLI history after the writer releases it.
VS Code has a separate store.
The model bridge only carries model operations.
The [security model](./security) describes the trust decision at each boundary.
