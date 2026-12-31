# Contributing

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

## Checks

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
Use `pnpm build:test-deps` before a focused package check.
The installed tests use temporary profiles.
Only `bash scripts/reinstall.sh` without `--build-only` installs extensions into your editor.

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

## Testing in a sandbox

Use the [test runtime guide](docs/internal/test-runtime.md) for a nested extension host.
Run nested tests from a scratch copy, with the broker applying the narrower sandbox profile.
Keep the host repository and reference checkouts outside the writable tree.

## Docs

The public docs are VitePress pages under `docs/`. English is the root locale; `docs/zh/` is the
Chinese translation. `docs/internal/` is excluded from the site.

```sh
cd docs
npm ci
npm run dev
npm run build
```

When changing user-visible behavior, update the page that owns it — not the README. The README is a
landing page and should stay short.

The root `README.md` and `apps/vscode/README.md` must stay identical. The Marketplace listing
uses the package copy.

| Topic | Page |
| --- | --- |
| Terminal and JSON Lines | `docs/guide/cli.md` |
| Runtime, transports and migration | `docs/architecture/` |
| Chat UI | `docs/guide/chat.md` |
| Providers, wires, local bridge | `docs/guide/models.md` |
| Policy, sandbox, presets | `docs/guide/safety.md` |
| Decision records | `docs/guide/audit.md` |
| Context and compaction | `docs/guide/context.md` |
| Turn graph | `docs/guide/graphs.md` |
| Task graph and roles | `docs/guide/orchestration.md` |
| Journal and review | `docs/guide/checkpoints.md` |
| Skills | `docs/guide/skills.md` |
| Plugins, hooks, MCP | `docs/guide/extend.md` |
| Remote hosts | `docs/guide/remote.md` |
| Commands, tools, settings keys | `docs/reference/` |

`docs/zh/` is the Chinese translation of the same pages.

### Style

- One idea per paragraph; one sentence per line in the source.
- Sentence-case headings; one H1 per page.
- Backticks for identifiers, commands, settings and paths.
- Fenced code blocks carry a language.
- Tables for choices and defaults; avoid long bullet-essays.
- Explain a concept once and link to it elsewhere.
- No screenshots for now; Mermaid diagrams are welcome when they clarify a flow.
- Keep internal notes and status checklists in `docs/internal/`.

## Pull requests

- Keep one change per PR. Include the user-visible effect and the test that covers it.
- Run `pnpm -r check-types`, `pnpm -r lint` and `pnpm test` before pushing.
- Do not commit generated bundles or `docs/.vitepress/dist`.

## License

By contributing you agree that your contribution is licensed under AGPL-3.0-only.
