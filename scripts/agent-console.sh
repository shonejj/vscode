#!/usr/bin/env bash
#
# Sets up and starts Agent Console from a fresh checkout:
#   ./scripts/agent-console.sh [--build] [agent-console.ts options]
#
# The first run installs dependencies and builds; later runs start in a couple of seconds and
# rebuild on their own when the sources changed (a pull, a branch switch, an edit). --build
# forces a rebuild. Every other option goes to scripts/agent-console.ts (see --help there).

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
STAMP_FILE=out-agent-console/.build-stamp
if git rev-parse HEAD >/dev/null 2>&1; then
	STAMP="$(git rev-parse HEAD) $(git status --porcelain -- src product.json | cksum)"
else
	STAMP="no-git"
fi
if [ ! -f out/vs/platform/agentHost/node/agentHostServerMain.js ] || [ ! -f "$STAMP_FILE" ]; then
	BUILD=1
elif [ "$STAMP" != "no-git" ] && [ "$STAMP" != "$(cat "$STAMP_FILE")" ]; then
	echo "[agent-console] The sources changed since the last build"
	BUILD=1
fi

if [ "$BUILD" == "1" ]; then
	echo "[agent-console] Building (about a minute)"
	# The icon font comes from node_modules; the full compile copies it, these faster builds do not.
	cp node_modules/@vscode/codicons/dist/codicon.ttf src/vs/base/browser/ui/codicons/codicon/codicon.ttf
	# The agent host runs from out/; the console is one bundle in out-agent-console/. They build side by side.
	pnpm run transpile-client >/tmp/agent-console-transpile.log 2>&1 &
	TRANSPILE=$!
	node build/next/index.ts bundle --minify --target web --out out-agent-console >/tmp/agent-console-bundle.log 2>&1 &
	BUNDLE=$!
	if ! wait $TRANSPILE; then cat /tmp/agent-console-transpile.log >&2; exit 1; fi
	if ! wait $BUNDLE; then cat /tmp/agent-console-bundle.log >&2; exit 1; fi
	# Built-in extensions (themes, languages) the developer view loads
	pnpm run download-builtin-extensions >/dev/null 2>&1 || echo "[agent-console] Could not download built-in extensions; the developer view will miss some" >&2
	echo "$STAMP" > "$STAMP_FILE"
fi

exec node ./scripts/agent-console.ts "${ARGS[@]}"
