# Agent Client Protocol

Use `comonad acp` to give another editor a connection to the Comonad CLI.
[Configure a CLI provider](/guide/cli#connect-a-model) and check one terminal turn before debugging the editor connection.
Start one process for each workspace.

```sh
comonad acp --cwd /absolute/workspace
```

The adapter in `apps/cli/src/acp/` ships inside `apps/cli/dist/comonad.cjs`.
It uses the stable ACP v1 API in the [TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk), pinned to `2.16.1`.
Each process owns a CLI host, a connection and its own drafts.

## Start a conversation

The [stdio transport](https://agentclientprotocol.com/protocol/v1/transports) carries one UTF-8 JSON-RPC message per line.
Reserve stdout for the protocol and read diagnostics from stderr.
The CLI rejects `--json`, `--session` and positional prompts in ACP mode.

Send [initialize](https://agentclientprotocol.com/protocol/v1/initialization) first.
Replace the example path with the absolute workspace path.
Wait for each response before sending the next request and substitute the returned session ID for `<id>`.

```jsonl
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}
{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/absolute/workspace","mcpServers":[]}}
{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"<id>","prompt":[{"type":"text","text":"Describe this project."}]}}
```

The server resolves `cwd` to the directory selected at launch.
Clients cannot add directories, MCP servers, system prompts or configuration overrides.
[Host permissions](./security) also apply to restored sessions.
For reviewed workspaces that need edits, start with `comonad acp --cwd /absolute/workspace --trust --allow-write`.

### Session lifecycle

| Method | What the client should expect |
| --- | --- |
| [`session/new`](https://agentclientprotocol.com/protocol/v1/session-setup) | A private draft with a new ID, absent from saved history until used |
| [`session/list`](https://agentclientprotocol.com/protocol/v1/session-list) | Up to 100 saved roots for this workspace, newest first. Pass `nextCursor` back as `cursor` for the next page |
| `session/load` | Open a saved root and replay its transcript as updates |
| `session/resume` | Open a saved root without replay |
| [`session/prompt`](https://agentclientprotocol.com/protocol/v1/prompt-turn) | Submit text or a resource link on an open session. Expect `session/update` notifications before the final response |
| `session/cancel` | Send a notification with `sessionId`. The original prompt returns `stopReason: "cancelled"` |

Listing needs no Harness startup.
Loading or resuming a session claims the [writer lease](./harness#single-writer) without automatically retrying a paused turn.
To retry deliberately, send `/resume` as the prompt on a paused session.
Serialize prompts for one session to avoid a busy error.
Other open sessions can progress independently.
Closing the connection aborts outstanding work and releases ownership.

### Inputs, updates and decisions

Only `text` and `resource_link` blocks are accepted.
A local `file:` URI must resolve to a file or directory inside the workspace and pass current and saved read exclusions.
The shared reference resolver initially supplies source metadata for a file.
Other URI schemes stay as text and links with embedded credentials are rejected.

Use update IDs to correlate [tool calls](https://agentclientprotocol.com/protocol/v1/tool-calls) and results.
A `session/request_permission` asks about one concrete call and offers `allow_once` or `reject_once`.
Only an explicit allow grants it.
Cancellation, failure or a two-minute timeout denies permission.
Clients advertising [form elicitation](https://agentclientprotocol.com/protocol/v1/elicitation) can answer choice questions.
Other clients skip the question.

| Result | Client action |
| --- | --- |
| `end_turn` | Finish displaying queued updates |
| `refusal` | Show the refusal and inspect tool policy |
| `max_tokens`, `max_turn_requests` | Review the exhausted budget before continuing |
| `cancelled` | Retire pending approvals and stop the activity indicator |
| JSON-RPC error `-32603` | Read the redacted message. A pause includes a hint to send `/resume`. Check possible prior billing before retrying |

## Optional extensions

Standard [plans](https://agentclientprotocol.com/protocol/v1/agent-plan) represent checklists.
Clients receive `plan` or, when negotiated, `plan_update`.
The [stable SDK schema](https://agentclientprotocol.com/protocol/v1/schema) used here has no fork or checkpoint review methods.
The pinned SDK only defines `session/fork` in its unstable schema.

Check `agentCapabilities._meta["io.github.zerodtree.comonad/agent"]` for `version: 1` and the available `methods` before calling an extension.
Every [extension method](https://agentclientprotocol.com/protocol/v1/extensibility) uses the prefix `_io.github.zerodtree.comonad/` and takes an open `sessionId`.

| Method suffix | Effect |
| --- | --- |
| `fork` | Branch an idle root and return a new `sessionId` |
| `taskGraph` | Return `graph` with dependencies, worker state and verification details, or `null` if absent |
| `pending` | Return `available` and visible pending `files` with change metadata |
| `keep` | Accept current versions as the review baseline |
| `undo` | Restore the baseline unless an external edit would be overwritten |

The server advertises review methods for trusted workspace writes and also checks that checkpoints are enabled at call time.
`keep` and `undo` require an idle session, a nonempty `paths` array of pending workspace-relative paths and fresh confirmation.
The server checks the saved and current write policies before and after approval.
An `overwrite` option is rejected.

## Verification and editor scope

Run `pnpm build:deps` followed by `pnpm --filter @comonad/cli test`.
`apps/cli/tests/acp.test.ts` drives the built agent with the SDK client, temporary workspaces and a local streaming provider.
It covers capability negotiation, process restarts, concurrency, approvals, cancellation, masking and review conflicts.
VS Code runs Harness in its own extension host for direct access to unsaved buffers, review conflicts and editor-specific features.
