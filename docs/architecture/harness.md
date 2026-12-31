# Harness lifecycle

`createHarness` in `packages/harness/src/create-harness.ts` creates a Cordis context for one client.
It binds logging, the host and settings before mounting the configured rows.
The promise waits for the initial catalog and MCP reload when those services are present.
The caller owns disposal even when a turn fails.

```ts
import { createHarness, type Host } from '@comonad/harness'

export async function ask(host: Host, text: string, signal: AbortSignal) {
  const app = await createHarness({ host })
  try {
    const session = app.createSession()
    return await app.runTurn({ sessionId: session.id, text, signal })
  } finally {
    await app.dispose()
  }
}
```

A host provides paths, trust, settings, key lookup, optional capabilities and execution.
The VS Code adapter adds window listeners, command transport, editor tools and UI rows.
`checkpoints` controls the journal and its editor surfaces together.
The CLI supplies a narrower tool policy and terminal or ACP event handlers.
Dispose stops active turns and releases the root plugin tree.
Repeated calls await the same shutdown.

## Session operations

- Use `createSession()` for a new draft.
  Use `openSession(id)` for an existing root in this workspace.
  Opening a missing ID fails.
- Pass the session ID to `runTurn`, `stop`, `resume`, `fork`, `promptPreview` and `contextReport`.
  Use a distinct `surface` to route events and approvals when several callers share one instance.
- Opening and recovering are separate operations.
  `openSession(id, { recover: true })` checks trust, workspace and ownership before scheduling recovery.
  Resuming a paused turn is an explicit user decision.
- Use `listSessions(directory, workspace)` for read-only history.
  It skips plugin initialization, recovery and store maintenance.

## Single writer

The root session and all of its children share a write lease.
A local SQLite sidecar, `sessions/.ownership.sqlite`, records the root, process, generation and deadline.
The normal lease is 30 seconds and renews every 10 seconds.
An exited process can be replaced earlier.
The generation check and file replacement run under the same `BEGIN IMMEDIATE` transaction.
An old writer that lost a lease cannot reclaim it on its next delayed flush.
An unrelated writer can work on a different root.
Store-wide cleanup waits if safety cannot be established.

Session JSON and the journal remain on disk in their existing formats.
The database coordinates writers on **one machine**.
Use a local filesystem.
Do not point multiple machines at one network share or run an older writer against a live upgraded store.
See [migration and recovery](./migration).

## Public entry points

| Import | Use |
| --- | --- |
| `@comonad/harness` | Lifecycle, host contracts, session and turn operations |
| `@comonad/harness/host` | Application adapters and shared host utilities |
| `@comonad/harness/browser` | Pure diff, journal and reference helpers |
| `@comonad/harness/plugin-api` | Types for resolvers, attachments and chat assets |
| `@comonad/harness/testing` | Fake host, scripted model and fixtures for tests |

Use TypeScript's `moduleResolution: "bundler"` when embedding the full host.
Cordis declarations use extensionless imports that strict Node ESM resolution rejects.
The browser and resolver contracts work independently with NodeNext.
`pnpm check-boundaries` compiles all three consumers outside the workspace with declaration checking enabled.

Plugins declare their capabilities under `comonad.requires`.
The host lends them its Cordis and schemastery modules.
The [DeepSeek Harness adapter](/guide/extend#deepseek-harness-plugins) supports tool registration, tool events and schemastery.
Internal agent and session objects stay private to each runtime.
