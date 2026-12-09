#!/usr/bin/env bash
#
# Sets up and starts Agent Console from a fresh checkout:
#   ./scripts/agent-console.sh [--build] [agent-console.ts options]
#
# The first run installs dependencies and builds the sources; later runs start straight away.
# Pass --build after pulling new changes to rebuild. Every other option goes to
# scripts/agent-console.ts (see --help there).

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

if ! command -v node >/dev/null 2>&1; then
	echo "Agent Console needs Node.js $(cat .nvmrc) or newer: https://nodejs.org" >&2
	exit 1
fi
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
WANTED_MAJOR=$(cut -d. -f1 < .nvmrc)
if [ "$NODE_MAJOR" -lt "$WANTED_MAJOR" ]; then
	echo "Agent Console needs Node.js $(cat .nvmrc) or newer, found $(node -v). With nvm: nvm install && nvm use" >&2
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

if [ "$BUILD" == "1" ] || [ ! -f out/vs/platform/agentHost/node/agentHostServerMain.js ]; then
	echo "[agent-console] Building"
	pnpm run transpile-client
fi

# Built-in extensions (themes, languages) the console and the developer view load
pnpm run download-builtin-extensions >/dev/null

exec node ./scripts/agent-console.ts "${ARGS[@]}"
