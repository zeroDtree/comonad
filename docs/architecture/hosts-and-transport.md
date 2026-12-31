# Hosts and transport

The host that runs Harness also owns the workspace.
It resolves paths, applies policy, obtains approvals, maintains the journal and starts the sandbox.
`ExecutionHost` is the final file and process interface for authorized operations.
The default `LocalExecutionHost` uses the filesystem shared with the journal, scratch directory and broker.
Only model operations can cross the model bridge.

## Model selection

| Reference | Destination |
| --- | --- |
| `lab:example` | Runtime provider `lab` on the workspace host |
| `remote/lab:example` | The same runtime provider, including on a local workspace |
| `local/lab:example` | The selected client-side bridge, using its own provider catalog and keys |
| `auto` | Prefer an available client catalog when loaded, then use runtime selection |

The router uses internal IDs `runtime`, `vscode` and `ssh`.
An explicit `local/` request requires a bridge.
For a remote CLI run, use [`comonad-ssh`](/guide/cli#use-a-model-on-the-ssh-client) and select `--model local/lab:example`.
Open the [remote guide](/guide/remote) for VS Code window placement.

## Model RPC v3

`packages/protocol` defines the protocol version and the `model.v1`, `model.streaming` and `model.complete` capabilities.
`ModelBridgeClient` owns handshake, lease checks, chunking, cancellation and deadlines.
`HostTransport.invoke` dispatches each request at most once.
The VS Code adapter invokes extension commands.
The SSH adapter frames the same messages on an authenticated socket.

The shared RPC server in `packages/model-host` binds uploads and streams to their connection.
It enforces 16 MiB per request, up to 256 KiB per upload chunk and at most eight simultaneous streams per connection.
It also bounds pending events, total streamed bytes and active requests across clients.
The provider runtime still owns protocol-specific retries and usage accounting.

| Condition | Action |
| --- | --- |
| Previously negotiated host unavailable | Try to reconnect for a bounded interval, two seconds by default |
| Request known to be unsent | Use a configured runtime fallback only if the failure was not a timeout |
| Timeout or unknown outcome after dispatch | Pause and surface the uncertainty. Never silently replay the operation |
| User cancels or the connection closes | Stop outstanding work and release connection resources |

An explicit resume is a new decision and can cause another provider charge.
To retry a suspended remote turn, start a fresh connection with `comonad-ssh --resume ID`.
Use the same remote working directory and repeat only the grants you still intend to allow.

## SSH bootstrap

1. The wrapper verifies the SSH host through the existing SSH configuration, starts a private control connection and requests loopback-only forwarding.
2. `comonad model serve` binds `127.0.0.1`.
   It sends the selected port and a random 32-byte secret to its parent through a dedicated pipe.
3. The wrapper obtains the allocated remote port, then sends a single bootstrap record to the remote process on stdin.
   Provider environment variables and the SSH agent are not forwarded by the wrapper.
4. The two endpoints authenticate using a TLS 1.3 pre-shared key.
   The listener accepts one authenticated peer within 30 seconds, closes the listener and invalidates the credential.
   Disconnect cancels the associated model operations.

The remote client receives prompts and replies, plus a short-lived ability to consume model service.
Only use hosts you trust with those data and that cost.
The installed CLI integration test exercises real OpenSSH forwarding against a temporary server.

## Other protocols

[ACP](./acp) uses a separate JSON-RPC connection for editor sessions, approvals and cancellation.
[CLI JSON Lines](/guide/cli#read-json-lines) is a turn event stream.
The editor webview messages remain private to `apps/vscode`.
