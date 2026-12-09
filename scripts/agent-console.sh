#!/usr/bin/env bash
#
# Sets up and starts Agent Console from a fresh checkout:
#   ./scripts/agent-console.sh [--build] [console options, see --help]
#
# The first run installs dependencies and builds (a few minutes). Later runs start in a second or
# two, and rebuild by themselves when the sources changed. --build forces a rebuild. Every other
# option goes to the console router, console/router/main.ts.

set -e

if [[ "$OSTYPE" == "darwin"* ]]; then
	realpath() { [[ $1 = /* ]] && echo "$1" || echo "$PWD/${1#./}"; }
	ROOT=$(dirname "$(dirname "$(realpath "$0")")")
else
	ROOT=$(dirname "$(dirname "$(readlink -f "$0")")")
fi
cd "$ROOT"

BUILD=0
ARGS=()
for arg in "$@"; do
	if [ "$arg" == "--build" ]; then
		BUILD=1
	else
		ARGS+=("$arg")
	fi
done

WANTED_MAJOR=$(cut -d. -f1 < .nvmrc)
if ! command -v node >/dev/null 2>&1; then
	echo "Agent Console needs Node.js $WANTED_MAJOR ($(cat .nvmrc) or a later $WANTED_MAJOR.x): https://nodejs.org" >&2
	exit 1
fi
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
if [ "$NODE_MAJOR" != "$WANTED_MAJOR" ]; then
	echo "Agent Console needs Node.js $WANTED_MAJOR ($(cat .nvmrc) or a later $WANTED_MAJOR.x), found $(node -v). With nvm: nvm install && nvm use" >&2
	exit 1
fi

if ! command -v pnpm >/dev/null 2>&1; then
	echo "[agent-console] Enabling pnpm through corepack"
	if ! corepack enable pnpm >/dev/null 2>&1; then
		npm install -g corepack
		corepack enable pnpm
	fi
fi

if [ ! -d node_modules ]; then
	echo "[agent-console] Installing dependencies (first run, takes a few minutes)"
	pnpm install
	BUILD=1
fi

# The sources the build was made from: the commit plus any local edits.
STAMP_FILE=out/.agent-console-stamp
if git rev-parse HEAD >/dev/null 2>&1; then
	STAMP="$(git rev-parse HEAD) $(git status --porcelain -- src extensions product.json | cksum)"
else
	STAMP="no-git"
fi
if [ ! -f out/vs/platform/agentHost/node/agentHostServerMain.js ] || [ ! -f out/server-main.js ] || [ ! -f "$STAMP_FILE" ]; then
	BUILD=1
elif [ "$STAMP" != "no-git" ] && [ "$STAMP" != "$(cat "$STAMP_FILE")" ]; then
	echo "[agent-console] The sources changed since the last build"
	BUILD=1
fi

if [ "$BUILD" == "1" ]; then
	echo "[agent-console] Building the engine and VS Code (about a minute)"
	LOGS=$(mktemp -d)
	# The icon font comes from node_modules; the full compile copies it, the fast builds do not.
	cp node_modules/@vscode/codicons/dist/codicon.ttf src/vs/base/browser/ui/codicons/codicon/codicon.ttf
	pnpm run transpile-client >"$LOGS/transpile.log" 2>&1 &
	TRANSPILE=$!
	pnpm run build-fast-extensions >"$LOGS/extensions.log" 2>&1 &
	EXTENSIONS=$!
	if ! wait $TRANSPILE; then cat "$LOGS/transpile.log" >&2; exit 1; fi
	if ! wait $EXTENSIONS; then cat "$LOGS/extensions.log" >&2; exit 1; fi
	# Themes and language support that VS Code downloads rather than builds
	pnpm run download-builtin-extensions >/dev/null 2>&1 || echo "[agent-console] Could not download the built-in extensions; VS Code will miss some themes and languages" >&2
	echo "$STAMP" > "$STAMP_FILE"
fi

# VS Code in each project installs plugins from Open VSX (a local product.overrides.json wins).
[ -f product.overrides.json ] || cp console/product.overrides.json product.overrides.json

# The console page: under a second
node console/web/build.ts

exec node console/router/main.ts "${ARGS[@]}"
