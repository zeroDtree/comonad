#!/usr/bin/env bash
# Rebuild the Comonad monorepo and install both VSIXs into VS Code.
#
# Usage:
#   ./scripts/reinstall.sh              build, package and install
#   ./scripts/reinstall.sh --build-only build and package, but do not install
#
# Environment:
#   CODE_CMD=code-insiders   the VS Code CLI to install into (default: auto-detect)

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

BUILD_ONLY=0
for arg in "$@"; do
	case "$arg" in
		--build-only) BUILD_ONLY=1 ;;
		-h | --help)
			sed -n '1,18p' "$0"
			exit 0
			;;
		*)
			echo "Unknown argument: $arg" >&2
			exit 2
			;;
	esac
done

command -v node >/dev/null 2>&1 || { echo "node is required (Node 24 recommended)." >&2; exit 1; }
command -v pnpm >/dev/null 2>&1 || { echo "pnpm is required." >&2; exit 1; }

if [ ! -d node_modules ]; then
	echo "→ Installing dependencies"
	pnpm install --frozen-lockfile
fi

VERSION="$(node -p "require('./apps/vscode/package.json').version")"
MAIN_VSIX="$ROOT/comonad-$VERSION.vsix"
LOCAL_VSIX="$ROOT/comonad-local-$VERSION.vsix"
node scripts/release.mjs pair

if [ "$BUILD_ONLY" = 1 ]; then
	echo "→ Built $MAIN_VSIX and $LOCAL_VSIX (not installed)"
	exit 0
fi

if [ -n "${CODE_CMD:-}" ]; then
	CODE="$CODE_CMD"
else
	CODE=""
	for candidate in code code-insiders cursor; do
		if command -v "$candidate" >/dev/null 2>&1; then
			CODE="$candidate"
			break
		fi
	done
fi
if [ -z "$CODE" ]; then
	echo "No VS Code CLI found. Set CODE_CMD=code (or code-insiders, cursor)." >&2
	exit 1
fi

echo "→ Installing both VSIXs into $CODE (local machine)"
"$CODE" --install-extension "$MAIN_VSIX" --force
"$CODE" --install-extension "$LOCAL_VSIX" --force

echo "→ Installed:"
"$CODE" --list-extensions --show-versions | grep -iE '^zerodtree\.comonad(-local)?@' || true
echo
echo "Reload VS Code (Developer: Reload Window). For a remote window, install the VSIXs through the Remote Extensions view so each half lands on its correct host."
