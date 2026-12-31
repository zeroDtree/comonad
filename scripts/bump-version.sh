#!/usr/bin/env bash
# Prepare a Comonad release: bump versions, sync snippets, update CHANGELOG,
# and commit the release preparation. Tagging and publishing are separate.
#
# Run `scripts/bump-version.sh --help` for options.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

BRANCH="main"
TARGET=""
NOTES=""
ASSUME_YES=0
DRY_RUN=0
NO_CHANGELOG=0
NO_COMMIT=0

usage() {
	cat <<'EOF'
Prepare a Comonad release.

Usage:
  scripts/bump-version.sh <patch|minor|major|x.y.z> [options]

What it does:
  1. checks that the local branch is clean
  2. bumps the root package, both extensions, the CLI and the extension pack
  3. syncs versioned archive names in the installation guides
  4. promotes Unreleased in CHANGELOG.md, falling back to commit subjects if empty
  5. commits "release: x.y.z"

This command is local only. Run pnpm release:local to build archives.

Options:
  -y, --yes          do not ask for confirmation
      --dry-run      print the plan and exit; change nothing
      --notes TEXT   use these notes for this version and leave Unreleased pending
      --no-changelog do not edit CHANGELOG.md
      --no-commit    write the files but do not commit
      --branch NAME  release branch (default: main)
  -h, --help         show this help

Examples:
  scripts/bump-version.sh patch --dry-run
  scripts/bump-version.sh minor --notes "Add the new tool and fix the parser" --yes

Requires git and node.
EOF
}

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
info() { printf '\n→ %s\n' "$*"; }

while [ $# -gt 0 ]; do
	case "$1" in
		-y | --yes) ASSUME_YES=1 ;;
		--dry-run) DRY_RUN=1 ;;
		--no-changelog) NO_CHANGELOG=1 ;;
		--no-commit) NO_COMMIT=1 ;;
		--notes)
			[ $# -ge 2 ] || die "--notes needs a value"
			NOTES="$2"
			shift
			;;
		--branch)
			[ $# -ge 2 ] || die "--branch needs a value"
			BRANCH="$2"
			shift
			;;
		-h | --help)
			usage
			exit 0
			;;
		-*)
			die "unknown option: $1"
			;;
		*)
			[ -z "$TARGET" ] || die "unexpected argument: $1"
			TARGET="$1"
			;;
	esac
	shift
done

[ -n "$TARGET" ] || {
	usage >&2
	exit 2
}

for cmd in git node; do
	command -v "$cmd" >/dev/null 2>&1 || die "$cmd is required"
done

info "Checking repository"
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "not a git repository"
CURRENT_BRANCH="$(git branch --show-current)"
[ "$CURRENT_BRANCH" = "$BRANCH" ] || die "must be on $BRANCH (current: $CURRENT_BRANCH)"
[ -z "$(git status --porcelain)" ] || die "working tree is not clean; commit or stash first"

node scripts/sync-vsix-version.mjs --check
OLD_VERSION="$(node -p "require('./package.json').version")"

bump_semver() {
	node -e '
		const [kind, current] = process.argv.slice(1);
		const [major, minor, patch] = current.split(".").map(Number);
		if (kind === "patch") console.log(`${major}.${minor}.${patch + 1}`);
		else if (kind === "minor") console.log(`${major}.${minor + 1}.0`);
		else console.log(`${major + 1}.0.0`);
	' "$1" "$2"
}

version_gt() {
	node -e '
		const [a, b] = process.argv.slice(1).map(v => v.split(".").map(Number));
		const gt = a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2])));
		process.exit(gt ? 0 : 1);
	' "$1" "$2"
}

case "$TARGET" in
	patch | minor | major)
		NEW_VERSION="$(bump_semver "$TARGET" "$OLD_VERSION")"
		;;
	*)
		NEW_VERSION="${TARGET#v}"
		node -e 'if (/^\d+\.\d+\.\d+$/.test(process.argv[1]) === false) process.exit(1)' "$NEW_VERSION" || \
			die "version must be patch, minor, major or x.y.z"
		;;
esac
version_gt "$NEW_VERSION" "$OLD_VERSION" || die "$NEW_VERSION must be greater than $OLD_VERSION"

TAG="v$NEW_VERSION"
if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
	die "tag $TAG already exists"
fi
RELEASE_NOTES="(skipped)"
if [ "$NO_CHANGELOG" != 1 ]; then
	[ -f CHANGELOG.md ] || die "CHANGELOG.md not found"
	CHANGELOG=(node scripts/changelog.mjs prepare "$NEW_VERSION" --notes="$NOTES")
	RELEASE_NOTES="$("${CHANGELOG[@]}")"
fi

cat <<EOF

Release plan
  branch:      $BRANCH
  version:     $OLD_VERSION -> $NEW_VERSION
  artifacts:   both extensions, extension pack, CLI
  changelog:   $([ "$NO_CHANGELOG" = 1 ] && echo "skipped" || echo "CHANGELOG.md")
  changes:
$(printf '%s\n' "$RELEASE_NOTES" | sed 's/^/    /')

EOF

if [ "$DRY_RUN" = 1 ]; then
	info "Dry run: nothing changed, nothing committed"
	exit 0
fi

if [ "$ASSUME_YES" != 1 ]; then
	printf 'Continue? [y/N] '
	read -r ANSWER
	case "$ANSWER" in
		y | Y | yes | YES) ;;
		*)
			echo "Aborted."
			exit 1
			;;
	esac
fi

info "Bumping $OLD_VERSION -> $NEW_VERSION"
node scripts/sync-vsix-version.mjs --set "$NEW_VERSION"

if [ "$NO_CHANGELOG" != 1 ]; then
	info "Updating CHANGELOG.md"
	"${CHANGELOG[@]}" --write
fi

node scripts/sync-vsix-version.mjs --check
git diff --check || die "diff has whitespace errors"

FILES=(
	apps/vscode/package.json
	apps/vscode-local/package.json
	apps/cli/package.json
	apps/cli/README.md
	package.json
	packaging/comonad-extension-pack/package.json
	README.md
	README.zh-CN.md
	apps/vscode/README.md
	apps/vscode/README.zh-CN.md
	docs/index.md
	docs/zh/index.md
)
[ "$NO_CHANGELOG" = 1 ] || FILES+=(CHANGELOG.md)

if [ "$NO_COMMIT" = 1 ]; then
	info "Version files written (not committed)"
	printf '  %s\n' "${FILES[@]}"
	echo "Build the archives locally with pnpm release:local."
	exit 0
fi

info "Committing the release preparation"
git add "${FILES[@]}"
git commit -m "release: $NEW_VERSION" || die "git commit failed; inspect git status"

info "Prepared $NEW_VERSION locally"
echo "Build the archives with pnpm release:local."
