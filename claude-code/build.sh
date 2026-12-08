#!/bin/bash
# Builds the Claude Code plugin's bridge: one ES module for Node 22, into
# plugin/bridge/bridge.mjs (claude-code/README.md).
set -euo pipefail
cd "$(dirname "$0")/.."
version="${1:-dev+$(git rev-parse --short HEAD)}"
node_modules/.bin/esbuild extension/src/claude/bridge.ts \
  --bundle --platform=node --format=esm --target=node22 \
  --external:'@earendil-works/*' \
  --define:PIRC_VERSION="\"$version\"" \
  --banner:js='import { createRequire as __pircCreateRequire } from "node:module"; const require = __pircCreateRequire(import.meta.url);' \
  --legal-comments=none --log-level=warning \
  --outfile=claude-code/plugin/bridge/bridge.mjs
