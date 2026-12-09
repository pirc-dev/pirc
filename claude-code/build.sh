#!/bin/bash
# Builds what the Claude Code plugin runs: the bridge, pircd and the join,
# each one ES module for Node 22.
#
#   claude-code/build.sh [<version> [<out-dir>]]
#
# Into claude-code/plugin/bridge/ by default, for trying the plugin from this
# folder (claude-code/plugin/README.md); sh/build.sh claude-code builds the
# plugin whole, as published.
set -euo pipefail
cd "$(dirname "$0")/.."
version="${1:-dev+$(git rev-parse --short HEAD)}"
out="${2:-claude-code/plugin/bridge}"
mkdir -p "$out"
node_modules/.bin/esbuild extension/src/claude/bridge.ts \
  --bundle --platform=node --format=esm --target=node22 \
  --external:'@earendil-works/*' \
  --define:PIRC_VERSION="\"$version\"" \
  --banner:js='import { createRequire as __pircCreateRequire } from "node:module"; const require = __pircCreateRequire(import.meta.url);' \
  --legal-comments=none --log-level=warning \
  --outfile="$out/bridge.mjs"
# The extension's own pircd and join, as sh/build.sh extension bundles them.
# Node 22 and 24 run TypeScript with a flag that Node 26 no longer takes.
ts=(node)
if node --experimental-transform-types --no-warnings -e '' 2>/dev/null; then ts+=(--experimental-transform-types --no-warnings); fi
"${ts[@]}" sh/bundle.ts extension-pircd "$version" "$out/pircd.mjs" >/dev/null
"${ts[@]}" sh/bundle.ts extension-join "$version" "$out/join.mjs" >/dev/null
