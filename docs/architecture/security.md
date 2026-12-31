# Security and trust

Check `comonad config show` for the workspace and trust state before sending your first prompt.
Try `comonad run --json "Describe this directory"` in a small, untrusted project.
Review project settings, providers, hooks, MCP commands and plugins before granting trust.
A prompt and the context included in a model call go to the selected provider.
A restriction on network tools does not make model inference offline.

## Effective permissions

1. The client chooses its maximum capabilities.
   VS Code supplies Workspace Trust.
   The CLI uses a one-time grant or an owner-only record tied to the canonical workspace and directory identity.
2. Harness intersects these capabilities with the session policy, including restored cursors and delegated work.
   A saved allow rule cannot grant a capability the host withheld.
3. The tool policy checks arguments, paths and approval requirements before execution.
   The execution host applies the sandbox profile.
   A nested broker request cannot widen the outer profile.

The CLI ignores untrusted workspace settings, project plugins, hooks and MCP.
In a trusted workspace, automation still needs explicit [CLI flags](/guide/cli#control-what-a-turn-can-do).
The CLI offers shell tools and `git_diff` only with a usable OS sandbox.
On Linux, installing `bwrap` alone may be insufficient.
When the current process cannot create a private network namespace, `--allow-shell` leaves these tools disabled.
File tools still work under the workspace policy.
The journal covers file-tool edits.
Review shell effects separately with version control.

### What each host can grant

| Context | Upper bound before session policy and approval checks |
| --- | --- |
| Untrusted CLI workspace | A limited set of read, search, planning and calculation tools. Workspace settings are ignored |
| Trusted interactive terminal | File writes can be offered for approval. Shell and network still require separate grants |
| Trusted JSON, piped CLI or ACP | File edits require `--allow-write`. Shell tools require `--allow-shell`. Network tools require `--allow-network` |
| VS Code workspace extension | VS Code Workspace Trust, work mode, tool policy and the selected sandbox mode apply on the workspace host |

The [five sandbox modes](/guide/safety) distinguish workspace and wider reads, workspace writes and unrestricted access.
`workspace-only` confines both reads and writes to the workspace.
`workspace-write` allows wider reads while restricting writes to the workspace.
Without an OS sandbox the workspace extension locks the selection to `no-sandbox`.
The CLI keeps file restrictions and removes shell capabilities.

The CLI applies `workspace-read` or `workspace-only` as a maximum scope, intersected with the session policy.
It adds the user library, the workspace's `.comonad` directory and `.env` paths to its read exclusions.
These restrictions are implemented in `apps/cli/src/host/node.ts` and `packages/harness/src/contracts/access.ts`.

A remembered POSIX trust grant binds the canonical path, device, inode and directory birth time.
Replacing a checkout may require a fresh review and grant.
Use `comonad config untrust --cwd DIR` to revoke an existing grant, then restart long-running clients to reload their policy.

## Credentials

| Location | Credential source |
| --- | --- |
| VS Code provider | SecretStorage on the host making the request, with the provider's environment fallback |
| CLI provider | Environment first by default, then `~/.comonad/credentials/` |
| SSH client-side provider | Local CLI settings and credentials, with a one-use authenticated connection to the remote runtime |

An explicit `keySource` selects the preferred credential when both are available.
The other source remains a fallback.
After removing a stored key, check for a matching environment variable and other providers sharing that base URL.
CLI credentials are ordinary **unencrypted** owner-only files on POSIX.
Each file must have mode `0600`, a single hard link and the current owner.
New private directories use `0700`.
The CLI checks ownership and rejects group or other write access on existing configuration, state and credential directories.
Use a fresh private `COMONAD_HOME` if the existing directory is shared.
The CLI rejects insecure records and refuses persistent key and trust grants where it cannot enforce the file policy.
Use environment credentials and `--trust` on Windows.
Keep `COMONAD_HOME` outside project checkouts.

The host registers resolved keys for redaction.
The model host masks matching replies, including values split across streamed chunks, before they reach consumers.
An echoed secret in a proposed tool argument prevents execution.
Terminal and ACP history display mask credentials identifiable from current settings.
Redaction cannot identify an arbitrary secret copied into a prompt, an old key no longer configured or every possible transformation.
Inspect logs before sharing them.

## Executable integrations

Shell, hook and MCP children inherit a small list of identity, executable path, locale and temporary-directory variables.
Configured child environment entries are literal values for that integration.
The child still has the operating system permissions of its execution context.
Only enable programs you have reviewed.

Cordis plugins execute JavaScript inside the host process.
They can read process memory, environment variables and files accessible to the host.
Module shims let a plugin share service classes.
They provide no isolation.
User-installed plugins and the local SSH client configuration must be trusted independently of the project.

## Review a permission change

Use one test workspace and a separate private `COMONAD_HOME`.
Test an untrusted invocation, a trusted invocation with the intended flag and a resumed session with the flag removed.
Check the actual file or process effect as well as the tool result.
Editor approvals can remember a proposed rule for the current chat.
[ACP](./acp) confirmations grant one call.
In unattended CLI runs a request needing an answer is denied.

## Verification

`pnpm test:installed-cli --ssh` runs the installed application against isolated fixtures.
It checks denials, approvals, cancellation, history, credential reflection, concurrent sessions and a lost SSH response.
`pnpm test:installed-vsix` exercises a clean editor profile.
See [development](/development) for prerequisites and [migration](./migration) for rollback.
