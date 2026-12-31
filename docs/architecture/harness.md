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

### Initialization and shutdown

The Harness catalog discovers skills, subagent roles and custom slash commands from disk.
A provider's [model listing](./hosts-and-transport) has a separate lifecycle.
For embedded tests, use `pluginFiles: false` with explicit `rows` to register enabled rows without loading plugin files.
Bind a `modelTransport` only when a client-side model host is available.

Close the application in `finally`.
The agent stops its active turns before Cordis releases services.
Startup failures also dispose the partial tree.
This cleanup lets another client claim saved work.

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

## History and search

The VS Code workspace host points the optional `sessionHistoryFile` field at `.session-history-v1` beside the sessions directory.
`SessionHistory` in `packages/harness/src/services/session-history.ts` maintains this private index.
It stores file identities and small summaries for visible roots, including titles, workspace paths, message counts and pause or recovery flags.
Child and unused files only need an identity stamp.
The index omits transcripts and grants, but titles and paths can still be sensitive.

| Operation | How much work it does |
| --- | --- |
| First scan | Read documents and yield between files after about 6 ms of work so other events can run |
| Later scans | Check the directory and file stamps, re-read changed entries and drop missing ones |
| Open or recover | Check the actual document, parent and workspace before selecting or scheduling it |
| Search | Filter by workspace before loading text, check cancellation between documents and stop at the page limit |
| Stream | Route fragments by active session ID without reading a document for each fragment |

The time budget bounds a batch between files, so a large individual file can take longer.
A missing or unreadable index costs a new scan.
Cache writes are coalesced and a failed cache write does not invalidate a saved session.
The CLI and ACP read their own store through `listSessions`.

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

File revision checks protect against a second kind of race.
A document read records the identity of its open file descriptor.
For recent changes the store also retains a content digest to distinguish replacements inside the same filesystem clock tick.
Passive repaints may reuse the displayed document by file stamp while leaving stricter checks pending for the next active read or write.
A stale writer must reopen the current document instead of overwriting it.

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
