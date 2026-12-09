#!/usr/bin/env bash
#
# Installs the design skills used to design Agent Console into .agents/skills
# (gitignored; .claude/skills links there), each pinned to a reviewed commit:
#
#   frontend-design  https://github.com/anthropics/skills            Apache-2.0
#   taste-skill      https://github.com/Leonxlnx/taste-skill         MIT
#   impeccable       https://github.com/pbakaus/impeccable           Apache-2.0
#   ui-ux-pro-max    https://github.com/nextlevelbuilder/ui-ux-pro-max-skill  MIT
#
# Usage: ./scripts/install-design-skills.sh

set -e

if [[ "$OSTYPE" == "darwin"* ]]; then
	realpath() { [[ $1 = /* ]] && echo "$1" || echo "$PWD/${1#./}"; }
	ROOT=$(dirname "$(dirname "$(realpath "$0")")")
else
	ROOT=$(dirname "$(dirname "$(readlink -f "$0")")")
fi
DEST="$ROOT/.agents/skills"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# fetch <owner/repo> <commit> <folder in the repo> <skill name>
fetch() {
	local repo=$1 commit=$2 folder=$3 name=$4
	local dir="$TMP/${repo//\//_}"
	if [ ! -d "$dir" ]; then
		git init -q "$dir"
		git -C "$dir" fetch -q --depth 1 "https://github.com/$repo.git" "$commit"
		git -C "$dir" checkout -q FETCH_HEAD
	fi
	rm -rf "${DEST:?}/$name"
	mkdir -p "$DEST"
	cp -R "$dir/$folder" "$DEST/$name"
	echo "  $name  ($repo@${commit:0:7})"
}

echo "Installing design skills into $DEST"
fetch anthropics/skills c82f95bc9d46711013adb11f692bcd915f559ce0 skills/frontend-design frontend-design
fetch Leonxlnx/taste-skill 952435f63acece7d2fcb4b4d3c1786c1c43603e0 skills/taste-skill taste-skill
fetch pbakaus/impeccable 446a8aa66ce04ca9cfc5290c8b6352507cb57942 .claude/skills/impeccable impeccable
fetch nextlevelbuilder/ui-ux-pro-max-skill 9ea32acb021f2a8cc1389cc941f9219c75d16e8e .claude/skills/ui-ux-pro-max ui-ux-pro-max
# pnpm install links .claude/skills to .agents/skills; make the link here too when it is missing.
if [ ! -e "$ROOT/.claude/skills" ]; then
	mkdir -p "$ROOT/.claude"
	ln -s ../.agents/skills "$ROOT/.claude/skills"
fi
echo "Done. Start a new Claude Code session to load them."
