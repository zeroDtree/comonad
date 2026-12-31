# Architecture and development

Start with the [architecture map](/architecture/overview).
`apps/vscode/src/app.ts` and `apps/cli/src/host/node.ts` both call [`createHarness`](/architecture/harness).
Keep editor APIs in the applications, domain services in `packages/harness` and independently installed packages in `plugins/`.
Use public exports with `workspace:*` dependencies.

## Build and test

Use Node.js 24 and pnpm 11.9.0 at the repository root.
Use a local filesystem and a desktop session for VS Code.
In a headless Linux environment, prefix commands that launch VS Code with `xvfb-run -a`.
Linux shell integration tests require Bubblewrap and permission to create namespaces.
Run `bwrap --unshare-net --ro-bind / / -- /usr/bin/true` in the test environment to check availability.
If it fails, the suite reports skipped sandbox integrations and still tests command refusal.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm check-types
pnpm lint
pnpm check-artifacts
pnpm check-boundaries
node scripts/sync-vsix-version.mjs --check
pnpm test
pnpm --filter comonad test:pair
```

`pnpm test` builds the shared packages and discovers tests in their owning workspaces.
The editor suite runs inside a real extension host.
The paired suite also requires the local model extension and an RPC handshake.
Set `COMONAD_VSCODE_EXECUTABLE` to the absolute path of a compatible local executable to reuse it.
Press F5 in VS Code to build both extensions and launch a development host.
Select **Comonad workspace extension** to debug the workspace side alone.
The **Both extensions** test task builds its own dependencies and checks the local RPC handshake.

For a shorter loop after building the dependencies, run `pnpm --filter @comonad/harness test` or `pnpm --filter @comonad/cli test`.
Use `pnpm watch:esbuild` for editor assets and plugin bundles.
Run `pnpm build:deps` again after editing a shared library.

### Optional browser checks

Run `pnpm build:editor` and then `pnpm --filter comonad test:webviews` to exercise Chat, Settings and Comonad Local in Chromium.
The tests use the bundled UI with a simulated VS Code bridge, temporary pages and local fixtures. Requests to external resources are blocked.
If Playwright is installed outside this workspace, set `COMONAD_PLAYWRIGHT` to the absolute path of its `playwright-core` package.
Set `COMONAD_CHROMIUM` to a compatible Chromium executable if the default browser is unavailable.
The regular `pnpm test` suite includes the host-side tests in `apps/vscode/node-tests` and requires no Playwright installation.

## Add a bundled plugin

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

On POSIX, the terminal tests need Python 3.
For the real SSH loopback test, install OpenSSH and `asyncssh==2.26.0` in a Python 3.12 virtual environment.
Activate it or set `COMONAD_SSH_PYTHON` to its interpreter and run `pnpm test:installed-cli --ssh`.
The test covers a dropped connection and one explicit resume.
Add `--baseline DIR` to `pnpm test:installed-vsix` to check each single-extension upgrade and a paired upgrade against an older set of three VSIX files.

`bash scripts/reinstall.sh --build-only` and `pnpm package:extension-pack` write individual VSIX files at the repository root.
Without `--build-only`, the reinstall script also installs both extensions in your editor.
`pnpm package:cli` writes the npm tarball under `dist/`.

## Prepare a version

Use `pnpm version:bump patch --dry-run` on a clean local `main` branch.
The actual command updates both extensions, the extension pack, the CLI, the root package, versioned install examples and the changelog.
It commits locally unless passed `--no-commit`.
The manual archive workflow runs the checks and uploads build artifacts.
Publishing, signing, tagging, deployment and repository cutover are separate owner operations.

## Documentation

Use Node.js 22 in `docs/` with its separate npm lockfile.

```sh
npm ci
npm run dev
npm run build
```

English is the site root and `zh/` contains the Chinese pages.
`internal/` holds local verification records and is excluded from the site.
Keep the two extension README copies identical.
