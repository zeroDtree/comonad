# Agent Client Protocol

Start `comonad acp` in the workspace a client should use. Configure a provider in the CLI
before starting the process. The adapter lives in `apps/cli/src/acp/` and ships inside
`apps/cli/dist/comonad.cjs`. It uses the stable **ACP v1** entry point of the
[TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk), pinned to `2.16.1`.

The [stdio transport](https://agentclientprotocol.com/protocol/v1/transports) carries one
UTF-8 JSON-RPC message per line. The process reserves stdout for the SDK and directs
diagnostics to stderr. Each process owns one connection, one CLI host and its own drafts.

## Start a conversation

Send [initialize](https://agentclientprotocol.com/protocol/v1/initialization) first.
An ordinary client can send these messages in order, waiting for each response and
substituting the returned session ID in the last request.

```jsonl
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}
{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/absolute/workspace","mcpServers":[]}}
{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"<id>","prompt":[{"type":"text","text":"Describe this project."}]}}
```

The absolute `cwd` must resolve to the CLI workspace. Clients cannot add directories, MCP
servers, system prompts or configuration overrides. Trust and the CLI flags bound every
session, including restored ones. Leave writes off unless the workspace is trusted and the
invocation explicitly permits them, for example `comonad acp --trust --allow-write`.

- [Session setup](https://agentclientprotocol.com/protocol/v1/session-setup) supports new
  drafts, `session/load` with transcript replay and `session/resume` without replay.
  Neither automatically runs suspended work. Send `/resume` as a prompt to retry a suspended
  turn explicitly. Only one client can hold a root session for writing at a time.
- [Session listing](https://agentclientprotocol.com/protocol/v1/session-list) reads saved
  roots in the selected workspace, newest first, without starting Harness. Pass the
  returned `nextCursor` as `cursor` to request another page. Unused drafts stay private.
- A [prompt turn](https://agentclientprotocol.com/protocol/v1/prompt-turn) accepts text
  and resource links. Local files and directories use the same reference resolver as the
  editor. A file reference initially carries source metadata. Other URIs remain text.
  Streamed replies and [tool calls](https://agentclientprotocol.com/protocol/v1/tool-calls)
  arrive as `session/update` notifications before the final response.
- A policy confirmation uses `session/request_permission` for a single call. Only an
  explicit allow selection grants it. An unanswered request expires after two minutes.
  Clients advertising [forms](https://agentclientprotocol.com/protocol/v1/elicitation)
  may also receive a choice question. Without this capability the question is skipped.
- Send `session/cancel` with the session ID to interrupt the current turn, including
  pending approvals. The original prompt returns `stopReason: "cancelled"`.
  Closing the connection aborts outstanding work and releases session ownership.

## Optional extensions

The [stable SDK schema](https://agentclientprotocol.com/protocol/v1/schema) in `schema/v1/schema.json` has no fork or checkpoint review methods.
Only `schema/v1/schema.unstable.json` contains `session/fork`. Standard
[plans](https://agentclientprotocol.com/protocol/v1/agent-plan) represent checklists.
Clients get `plan` or, when negotiated, `plan_update`. The graph extension adds dependency
edges, worker state and verification details.

Check `agentCapabilities._meta["io.github.zerodtree.comonad/agent"]` for `version: 1`
and the list of enabled methods. Each [extension method](https://agentclientprotocol.com/protocol/v1/extensibility)
has the prefix `_io.github.zerodtree.comonad/` and takes an open `sessionId`.

| Method suffix | Result or effect |
| --- | --- |
| `fork` | Fork an idle root and return its new `sessionId`. |
| `taskGraph` | Return `graph` with dependencies or `null` when no graph exists. |
| `pending` | Return checkpoint availability and pending file metadata. |
| `keep` | Accept the current versions of the selected files as the review baseline. |
| `undo` | Restore selected files to their baseline. An external change blocks the restore. |

The three review methods require trusted workspace writes and checkpoints.
Both mutations require an idle session, a nonempty `paths` array of pending workspace-relative
paths, the current write policy and a fresh confirmation. There is no overwrite option.

## Verification and editor scope

Run `pnpm --filter @comonad/cli test` after `pnpm build:test-deps`. The suite in
`apps/cli/tests/acp.test.ts` drives the built CLI through the standard SDK client,
temporary workspaces and an isolated HTTP streaming provider. It exercises clients
with and without optional capabilities, process restarts, concurrent sessions,
approval, cancellation, credential masking and review conflicts.

VS Code keeps its in-process Harness. Standard ACP covers the conversation loop.
Moving the editor would also require a way to coordinate unsaved editor buffers
and review conflicts across processes, plus a client for the optional graph and
checkpoint methods.
