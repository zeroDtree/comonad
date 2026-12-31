# Testing nested VS Code sessions

Use this guide for the opt-in tests that launch VS Code inside a test shell.
For ordinary extension, browser and paired tests, follow [build and test](../development.md).
The outer runtime already applies an OS sandbox.
On macOS a second sandbox application can fail with `EPERM`.
The nested editor suite asks the outer host's capability broker to launch a separate constrained process.

## What runs where

- `packages/harness/src/lib/scratch.ts` gives every session a short private scratch tree outside the
  workspace (`/private/tmp/comonad-<hash>` on macOS, `/tmp/...` on Linux). The length matters: VS Code
  puts its instance socket below `user-data`, and a `sun_path` above 103 bytes fails with `EINVAL`.
- `packages/harness/src/services/broker.ts` listens on `<scratch>/.broker/broker.sock` (0700/0600).
  A token is bound to one session and one capability. Requests carry a tool name and arguments,
  never a profile.
- `packages/harness/src/lib/broker-protocol.ts` checks requests. The profile is the narrower of the
  request and the outer capability. The broker can only tighten; a request wider than the outer
  sandbox is `BrokerCapabilityDenied`.
- `packages/harness/src/lib/broker-client.ts` is the nested side:
  `COMONAD_BROKER_SOCKET` and `COMONAD_BROKER_TOKEN` in the environment make `run_shell*` ask the host instead of
  calling `sandbox-exec`.
- `scripts/broker-vscode` is a transparent launcher. `apps/vscode/.vscode-test.mjs` points
  `useInstallation` at it when a broker endpoint exists; the real VS Code is spawned by the broker
  with the scratch-write profile (install read-only, `ud`/`ext`/test copy writable).

## How the nested suite runs

Use the [broker tests](../../apps/vscode/src/test/broker.test.ts) to prepare the test copy.
The test cases control the scratch directory and pass the capability to the child.

1. The outer suite prepares a short private scratch path and copies the required application, package, plugin and test files there.
   It excludes personal configuration, dependencies and test installations from the copy.
2. The nested extension reuses the compiled test bundle and links to the outer editor dependencies.
   The child test launcher clears `COMONAD_RUN_NESTED_E2E` to prevent recursion.
3. The [editor test configuration](../../apps/vscode/.vscode-test.mjs) checks the socket path length and creates `ud`, `ext` and an isolated home underneath the scratch directory.
   It chooses the executable via `COMONAD_VSCODE_EXECUTABLE` or the available host installation.
4. The wrapper forwards the launch to the broker.
   The child may write the test copy and its own scratch.
   The original workspace and installation remain outside that write scope.

## Failure modes

| Condition | Error |
|---|---|
| Nested process has no broker | `NestedSandboxUnsupported` |
| Request wider than the outer capability | `BrokerCapabilityDenied` |
| Depth above `MAX_BROKER_DEPTH` | `BrokerDepthExceeded` |
| Foreign or expired token | `BrokerTokenInvalid` |

`no-sandbox` is never automatically granted to a nested request. Run No sandbox tests on
the host, or rewrite them against the scratch/workspace profile they actually need.

## Verification

Build the test bundles with `pnpm test` first.
On a Mac with a desktop session and working Seatbelt support, run the two opt-in checks directly.
Linux requires Bubblewrap, Xvfb, xauth and a Node.js executable on the extension host's login PATH.
Prefix the command with `xvfb-run -a` on a headless host.
The broker starts a separate Xvfb inside the child sandbox. The host's X11 socket and credentials stay outside.

```sh
COMONAD_RUN_NESTED_E2E=1 pnpm --filter comonad exec vscode-test --grep 'minimal VS Code test|VS Code suite runs inside'
```

Then verify the rest of the test matrix.

- `pnpm check-types`
- `pnpm lint`
- `pnpm --filter comonad test` on the host (direct `sandbox-exec`, no broker)
- `pnpm --filter comonad-local test` and `pnpm --filter @comonad/protocol test` for the local/model contract
- `pnpm --filter comonad test:pair` for both extensions in one host
- A brokered run: `ud/logs/<timestamp>/main.log` exists, the install directory is unchanged, and a
  nested `run_shell` can write the test copy while a write to the host workspace is refused.
- Parallel subagents have separate sockets, tokens and scratch trees; a token from one session must
  not authenticate on another session's socket.
- Verify the profile with the platform sandbox and report skipped checks separately.
  Record the OS, editor build and whether the broker launched a child in the test report.
