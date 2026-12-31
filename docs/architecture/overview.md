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
