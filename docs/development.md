# Architecture and development

<span id="key-seams">Start with the [architecture map](/architecture/overview).</span>
<span id="source-layout">`apps/vscode/src/app.ts`</span> and `apps/cli/src/host/node.ts` both call [`createHarness`](/architecture/harness).
Keep editor APIs in the applications, domain services in `packages/harness` and independently installed packages in `plugins/`.
Use public exports with `workspace:*` dependencies.

## Get a local build running

Use Node.js 24 and pnpm 11.9.0 in the repository root.
The workspace extension requires VS Code 1.137 or newer.

```sh
pnpm install --frozen-lockfile
pnpm build
node apps/cli/dist/comonad.cjs --version
node apps/cli/dist/comonad.cjs --help
```

Open the repository root in VS Code and press F5 with **Comonad + Local Model Host** selected.
The **Build extensions** task runs `pnpm build:editor` before launching both extensions.
In the development window, run **Comonad: Open Chat** and **Comonad: Open Settings**.
Select the **Comonad workspace extension** launch configuration to exercise operation without the local extension.
For manual provider tests, put `COMONAD_HOME` in an empty private directory outside the checkout before starting the application.
This redirects user configuration, while VS Code still controls extension storage and SecretStorage.
Use fixtures for automated tests to avoid relying on personal credentials.

## Build and test

Use a local filesystem and a desktop session for VS Code.
In a headless Linux environment, prefix commands that launch VS Code with `xvfb-run -a`.
Linux shell integration tests require Bubblewrap and permission to create namespaces.
Run `bwrap --unshare-net --ro-bind / / -- /usr/bin/true` in the test environment to check availability.
If it fails, the suite reports skipped sandbox integrations and still tests command refusal.

```sh
pnpm check-types
pnpm lint
pnpm check-artifacts
pnpm check-boundaries
node scripts/sync-vsix-version.mjs --check
diff -q README.md apps/vscode/README.md
diff -q README.zh-CN.md apps/vscode/README.zh-CN.md
pnpm test
pnpm --filter comonad test:pair
```

`pnpm test` builds the shared packages and discovers tests in their owning workspaces.
The editor suite runs inside a real extension host.
The paired suite also requires the local model extension and an RPC handshake.
Set `COMONAD_VSCODE_EXECUTABLE` to the absolute path of a compatible local executable to reuse it.
Use the actual desktop executable, for example `/Applications/Visual Studio Code.app/Contents/MacOS/Code` on macOS.
The extension test launcher looks for a cached VS Code 1.148.0 if no override is set.
The **Both extensions** test task builds its own dependencies and checks the local RPC handshake.

### Choose a focused check

Run `pnpm build:deps` before focused checks.
Use the full suite before merging changes across application boundaries.

| Change | Command |
| --- | --- |
| Session ownership, history, policy, tools | `pnpm --filter @comonad/harness test` |
| Provider catalogs and wire protocols | `pnpm --filter @comonad/model test` |
| Model RPC and streaming | `pnpm --filter @comonad/protocol --filter @comonad/model-host test` |
| CLI, JSON Lines, ACP | `pnpm --filter @comonad/cli test` |
| Editor host with a simulated webview | `(cd apps/vscode && node ../../scripts/test-node.mjs node-tests)` |
| Local model host | `pnpm --filter comonad-local test` |

For latency regressions test repeated work as well as the first interaction.
`session-history.test.ts` checks reads on restart, `chat-target.test.ts` checks streaming and `settings-layers.test.ts` covers concurrent edits and probes.
See the [performance guide](/guide/performance) for interpreting those results.

Use `pnpm watch:esbuild` for editor assets and plugin bundles.
Run `pnpm build:deps` again after editing a shared library.

### Nested sandbox checks

The two nested editor tests are opt-in.
On a supported host with an available sandbox, run the **Nested sandbox checks** task or use the command below.
The broker starts the nested process in a scratch copy with a separate profile.
Keep the source checkout outside the writable scratch tree.

```sh
COMONAD_RUN_NESTED_E2E=1 pnpm --filter comonad test:broker
```

If the launcher reports `UnixSocketPathTooLong`, choose a short, dedicated physical directory for `COMONAD_SCRATCH`.
When a test shell has no network, point `COMONAD_VSCODE_EXECUTABLE` to an existing installation.

### Optional browser checks

Run `pnpm build:editor` and then `pnpm --filter comonad test:webviews` to exercise Chat, Settings and Comonad Local in Chromium.
The tests use the bundled UI with a simulated VS Code bridge, temporary pages and local fixtures. Requests to external resources are blocked.
If Playwright is installed outside this workspace, set `COMONAD_PLAYWRIGHT` to the absolute path of its `playwright-core` package.
Set `COMONAD_CHROMIUM` to a compatible Chromium executable if the default browser is unavailable.
The regular `pnpm test` suite includes the host-side tests in `apps/vscode/node-tests` and requires no Playwright installation.

## <span id="plugin-packages">Add a bundled plugin</span>

1. Create one workspace under `plugins/`.
   Use `plugins/math` and `plugins/pdf` as examples.
   Set a stable `name`, a JavaScript `main` under `dist/`, `comonad.plugin: true` and explicit `comonad.requires`.
2. Declare the plugin's tests, build, lint and type checks.
   Import only `@comonad/harness/plugin-api` from Harness.
   Declare browser assets in the manifest.
3. Build the plugin and its dependencies without building either application.

```sh
pnpm --filter comonad-plugin-pdf... build
pnpm --filter comonad-plugin-math... build
```

`scripts/plugins.cjs` discovers manifests and checks IDs, entry files and required assets.
The editor stages runtime files under `apps/vscode/packages/<id>/`.
The CLI stages them under `apps/cli/dist/plugins/<id>/`.
Never install a source checkout as a bundled plugin.
See [installation paths](/architecture/migration#plugin-paths).

## Package and verify

`pnpm package` builds production code.
`pnpm release:local` builds the dependencies, runs VSIX prepublish builds and packs the CLI.
It writes three VSIX archives, one CLI tarball and `SHA256SUMS` to `dist/release/`.
It leaves the editor profile and remote repositories untouched.

```sh
pnpm release:local
(cd dist/release && shasum -a 256 -c SHA256SUMS)
pnpm test:installed-cli
pnpm test:installed-vsix
```

On Linux, `(cd dist/release && sha256sum --check SHA256SUMS)` is the equivalent checksum command.
The installed CLI check installs the tarball and runtime dependencies in a temporary project.
The installed VSIX check verifies the loaded JavaScript against the archives, exercises a local streaming provider and restarts the editor using an isolated profile.
This detects a stale extension even when two builds share a version number.

On POSIX, the terminal tests need Python 3.
For the real SSH loopback test, install OpenSSH and `asyncssh==2.26.0` in a Python 3.12 virtual environment.
Activate it or set `COMONAD_SSH_PYTHON` to its interpreter and run `pnpm test:installed-cli --ssh`.
The test covers a dropped connection and one explicit resume.
Add `--baseline DIR` to `pnpm test:installed-vsix` to check each single-extension upgrade and a paired upgrade against an older set of three VSIX files.

`bash scripts/reinstall.sh --build-only` and `pnpm package:extension-pack` write individual VSIX files at the repository root.
Without `--build-only`, the reinstall script also installs both extensions in your editor.
`pnpm package:cli` writes the npm tarball under `dist/`.

To use the verified pair locally, install both implementation VSIX files from `dist/release/`.
When replacing a build with the same version, add `--force` to each `code --install-extension` command.
Save drafts, finish active turns and run **Developer: Reload Window**.
Keep the previous archives outside `dist/release/` before rebuilding.
See [migration and recovery](/architecture/migration) for state backups and rollback.

### Clean generated files

Run these commands from the **repository root**. Stop test watchers and the documentation server first.

| Command | Effect |
| --- | --- |
| `pnpm run clean --dry-run` | List what would be removed. Keep `run` so pnpm forwards the preview flag. |
| `pnpm clean` | Remove test output in the CLI, VS Code, model and Harness workspaces, VitePress cache and site output, and Comonad VSIX files at the repository root. |
| `pnpm clean:vsix` | Remove only those root-level VSIX files. |

The root scripts keep dependencies, development builds, release archives in `dist/` and local backups.
Move any root-level VSIX you want to keep into a backup directory before cleaning.

## <span id="releasing">Prepare a version</span>

Write the user-facing notes under the leading `Unreleased` heading in `CHANGELOG.md` and commit them.
Preview the change on a clean `main` branch. This example prepares a minor release.

```sh
pnpm version:bump minor --dry-run
pnpm version:bump minor
git show --stat HEAD
git push origin main
```

The script updates five manifests and the install examples, moves pending notes into the version entry and commits locally.
An empty section falls back to commit subjects. Use `--notes` to supply separate notes and keep pending changes, or `--no-commit` to review the files before committing.
On a `release: x.y.z` commit, CI also checks session rollback and mixed extension versions.
Running [Publish Comonad](https://github.com/zeroDtree/comonad/actions/workflows/publish.yml) manually rehearses the checks and uploads only the `comonad-archives` artifact.

**Pushing the tag below publishes a public release.** Check the version and wait for CI to pass on the release commit, then run these commands on that commit.

```sh
tag="v$(node -p "require('./package.json').version")"
git tag -a "$tag" -m "$tag"
git push origin "refs/tags/$tag"
```

The workflow rebuilds and tests the packages, then verifies the tag, manifests, checksums and release notes.
It uses Marketplace Trusted Publishing to upload both extensions followed by the pack.
GitHub Releases receives those same VSIX files, the CLI tarball and `SHA256SUMS`.
The publishing policy binds `zeroDtree/comonad`, `publish.yml` and the `marketplace` environment.
If an upload fails, rerun the failed jobs in the same run to reuse the tested files. The Marketplace client skips versions already uploaded.

## <span id="documents">Documentation</span>

Use Node.js 22 in `docs/` with its separate npm lockfile.

```sh
npm ci
npm run dev
```

Stop the development server or use another terminal in `docs/` for the production check.

```sh
npm run build
npm run preview
```

English is the site root and `zh/` contains the Chinese pages.
`internal/` holds local verification records and is excluded from the site.
Keep `README.md` and `README.zh-CN.md` in the repository root identical to their counterparts in `apps/vscode/`.

When changes to `docs/` or the [deployment workflow](https://github.com/zeroDtree/comonad/actions/workflows/deploy-docs.yml) reach `main`, GitHub Pages publishes the checked build at [blog.zerodtree.com/comonad/](https://blog.zerodtree.com/comonad/).
Use **Run workflow** on `main` to redeploy. Pull requests only build and check the site.

<span id="contributing">Before submitting changes, read the [contribution guide](https://github.com/zeroDtree/comonad/blob/main/CONTRIBUTING.md).</span>
<span id="next">Explore [models](/guide/models), [the turn loop](/guide/graphs) and [extensions](/guide/extend).</span>
