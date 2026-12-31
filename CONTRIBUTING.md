# Contributing to Comonad

[Build and test](docs/development.md) · [中文开发指南](docs/zh/development.md) · [Engineering records](docs/internal/index.md)

The VS Code workspace extension and the CLI share a headless Harness.
The local VS Code extension and the SSH service share a model host.
See the [architecture map](docs/architecture/overview.md) for package ownership.

## Setup

Use Node.js 24 and pnpm 11.9.0.
For editor work, use VS Code 1.137 or later.

```sh
pnpm install --frozen-lockfile
pnpm build
```

Press F5 for the Extension Development Host.
Run `node apps/cli/dist/comonad.cjs --help` for the terminal.
Set `COMONAD_HOME` to an empty directory outside the checkout when experimenting with settings or models.
Use the built-in fixtures in tests and keep personal credentials out of test processes.

From the repository root, preview generated files with `pnpm run clean --dry-run`.
Run `pnpm clean` to remove test output, the documentation cache and site build, and root-level Comonad VSIX files.
Dependencies, development builds and release archives under `dist/` stay in place.

## Choose the checks for your change

Build dependencies with `pnpm build:deps` before a focused check.
Use a fixture for external services, especially when exercising failure and cancellation paths.

| Change | First check |
| --- | --- |
| Agent, tools and session storage | `pnpm --filter @comonad/harness test` |
| Provider definitions or routing | `pnpm --filter @comonad/model test` |
| Local settings and credentials | `pnpm --filter comonad-local test` |
| RPC and dispatch | `pnpm --filter @comonad/protocol --filter @comonad/model-host test` |
| Terminal, SSH and ACP | `pnpm --filter @comonad/cli test` |
| Editor commands and decisions | `pnpm --filter comonad test` |
| Chat and settings UI | `pnpm build:editor`, then [run the browser checks](docs/development.md#optional-browser-checks) |
| Guides and install examples | [Build and check the documentation](#documentation) |

For runtime or packaging changes, run the full checks from the repository root.

```sh
pnpm check-types
pnpm lint
pnpm check-artifacts
pnpm check-boundaries
node scripts/sync-vsix-version.mjs --check
pnpm test
pnpm --filter comonad test:pair
pnpm release:local
pnpm test:installed-cli
pnpm test:installed-vsix
```

Use `xvfb-run -a` for editor commands on headless Linux.
The [development guide](docs/development.md) covers the optional OpenSSH test and mixed-version upgrades.
The installed tests use temporary profiles.
The archive commands above build and test in isolation.
Use `pnpm reinstall` only when you want to install both extensions in your own editor.

## Code

- Put runtime services, policies and tools under `packages/harness/src/`.
  Expose host capabilities through `contracts/` and release registrations with their Cordis effects.
- Keep UI, editor actions and Webview messages in `apps/vscode/`.
  Keep terminal and ACP adapters in `apps/cli/`.
- Use `@comonad/protocol` for model RPC.
  The shared RPC server and model dispatch live in `packages/model-host/`.
  Provider wire logic lives in `packages/comonad-model/`.
- Put independent plugin sources in `plugins/<short-name>/`.
  The manifest assigns the stable ID.
  The generated `apps/vscode/packages/` directory is disposable.
- Declare workspace dependencies with `workspace:*`.
  Import public exports.
  Use `@comonad/harness/testing` for fixtures and `@comonad/harness/plugin-api` for plugin types.
- Co-locate tests with their package.
  Exercise editor-only behavior in `apps/vscode/src/test/`.
  Changes to policy, session ownership, protocol messages and credential handling need regression tests.
  For performance changes, assert file reads or network calls as well as [measuring latency](docs/guide/performance.md).

## Testing in a sandbox

Use the [test runtime guide](docs/internal/test-runtime.md) for a nested extension host.
Run nested tests from a scratch copy, with the broker applying the narrower sandbox profile.
Keep the host repository and reference checkouts outside the writable tree.

## Documentation

Keep a landing page short and put detailed instructions in the guide that owns the behavior.
The extension's Marketplace description comes from the copies in `apps/vscode/`.
Make the same edit in both languages and sync the copies from the repository root.

```sh
cp README.md apps/vscode/README.md
cp README.zh-CN.md apps/vscode/README.zh-CN.md
node scripts/sync-vsix-version.mjs --check
```

| Topic | Source |
| --- | --- |
| Installation and first run | Root and package READMEs, [quickstart](docs/guide/quickstart.md) |
| Workflows, models, permissions and troubleshooting | `docs/guide/` |
| Commands, settings and tools | `docs/reference/` |
| Runtime and integrations | `docs/architecture/` and `docs/development.md` |
| Experiments and implementation records | [Internal index](docs/internal/index.md) |
| Changes since the last release | The unreleased section in [CHANGELOG.md](CHANGELOG.md) |

Every public page has a counterpart at the same relative path under `docs/zh/`.
Add topics to the shared navigation in `docs/.vitepress/config.ts`.
Use one H1, sentence-case headings, short paragraphs and language tags on fenced examples.
Keep identifiers and UI labels exact.
Show the action, expected result and a recovery step where useful.
Use Mermaid for flows and explain the outcome in text.
Check inbound links when renaming a heading.

Use Node.js 22 for the docs workspace and its own npm lockfile.

```sh
cd docs
npm ci
npm run build
npm run preview
```

Use `npm run dev` while editing.
The production build checks language pairs, local links, assets and fragment targets.
Verify the changed pages in a narrow viewport and in dark mode.
Check search results, navigation, code samples and diagrams.
The site excludes `docs/internal/` and serves files from `docs/public/` directly.
Keep secrets, raw session data and private traces out of both the repository and the build.

The [Pages workflow](.github/workflows/deploy-docs.yml) publishes the site under
[`/comonad/`](https://blog.zerodtree.com/comonad/) when changes to `docs/` or the workflow reach `main`.
Preserve existing page paths and heading IDs for readers following links from earlier versions.

## Pull requests

- Keep one change per PR. Include the user-visible effect and the test that covers it.
- Run `git diff --check` and report the checks you ran, including any environment-specific gaps.
- Do not commit generated bundles or `docs/.vitepress/dist`.

## License

By contributing you agree that your contribution is licensed under AGPL-3.0-only.
