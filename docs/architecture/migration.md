# Migration and recovery

The source tree separates applications, reusable packages and independently built plugins.
The editor extension IDs remain `zeroDtree.comonad`, `zeroDtree.comonad-local` and `zeroDtree.comonad-extension-pack`.
The local CLI package is `@comonad/cli` and installs `comonad` and `comonad-ssh`.

## Plugin paths

| Stage | Formula rendering | PDF extraction |
| --- | --- | --- |
| Source | `plugins/math/` | `plugins/pdf/` |
| Manifest ID | `comonad-plugin-math` | `comonad-plugin-pdf` |
| Editor staging | `apps/vscode/packages/comonad-plugin-math/` | `apps/vscode/packages/comonad-plugin-pdf/` |
| VSIX archive | `extension/packages/comonad-plugin-math/` | `extension/packages/comonad-plugin-pdf/` |
| Editor installation | `~/.comonad/plugins/comonad-plugin-math/` | `~/.comonad/plugins/comonad-plugin-pdf/` |

The editor uses the staged runtime packages.
Select the bundled entry or the built directory when installing manually.
Keep existing `cordis.yml` rows and `plugins/.defaults.json` intact.
The editor installs Math on first use if there is no prior decision.
A disabled or uninstalled default stays off.
PDF requires explicit installation.

The CLI ships the same IDs under `dist/plugins/` in its npm package.
Its private plugin root is `~/.comonad/state/extensions/`.
It can load PDF and skips Math because no chat webview is present.

## State locations

- The workspace extension uses the extension's `globalStorageUri` for sessions, attachments, checkpoints, memory, audit and temporary state.
- The CLI and ACP share `~/.comonad/state/` on their machine.
  Their user settings are `~/.comonad/settings.json`.
  Trusted workspace settings come from `<workspace>/.comonad/settings.json`.
- The local VS Code model extension reads `~/.comonad-local/settings.json`.
  The editor stores provider secrets separately in SecretStorage.
  The CLI has its own [credential rules](./security).
- `COMONAD_HOME` replaces the home directory in these user configuration paths.
  It does not redirect VS Code extension storage.

## Upgrade and rollback

1. Stop active clients and preserve a complete copy of the relevant store and configuration.
   Include attachments, review data and any SQLite companion files.
   Keep backups private.
2. Install matching archives from a [verified local build](/development).
   Open the intended workspace, check plugin states and test the model connection.
   Use `comonad session list --json` for a read-only CLI inventory.
3. If a release cannot start, revert to the previous set of archives.
   For a storage issue, stop all writers first and preserve the upgraded store separately.
   Verify the previous reader against a copy of the backup in an isolated profile before restoring anything.
4. Preserve work created since the backup.
   Never replace a live store to clear a lock.
   A crashed local process can be taken over.
   A writer that lost its generation needs a fresh client.
   Unknown future session formats are rejected for writing.

The current migration retains session JSON.
A separate [ownership database](./harness#single-writer) coordinates writers.
No automatic conversion between editor and CLI history takes place.
If credentials may have been exposed, revoke or rotate them and repeat the investigation with test credentials.
