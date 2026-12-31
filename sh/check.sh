#!/bin/bash
# Every check, in order; run this before pushing. GitHub runs it too
# (.github/workflows/check.yml).
set -euo pipefail
cd "$(dirname "$0")/.."

step() { printf '\n== %s\n' "$*"; }

step "install"
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm install --frozen-lockfile --silent

step "buf format"
node_modules/.bin/buf format --diff --exit-code

step "buf lint"
node_modules/.bin/buf lint

step "buf breaking (against origin/master)"
if git rev-parse --verify --quiet origin/master:proto >/dev/null; then
  node_modules/.bin/buf breaking --against '.git#branch=origin/master,subdir=proto'
else
  echo "skipped: origin/master has no proto/ yet"
fi

step "generate"
sh/generate.sh

step "go vet, test"
# The hosted mode is built only with its tag until it ships (docs/design.md,
# step 14), so both builds are vetted and the tagged one is tested too.
(cd relay && go vet ./... && go vet -tags hosted ./... && go test ./... && go test -tags hosted ./cmd/pirc-relay)

step "push gateway: no AGPL package among its dependencies"
# The gateway is MIT; the relay's server, registry and hosted mode are AGPL-3.0.
agpl=$(cd relay && go list -deps -test ./cmd/pirc-gateway ./internal/gateway \
  | grep -E '^pirc\.dev/relay/internal/(server|registry|hosted)( |$)' || true)
if [ -n "$agpl" ]; then
  echo "the gateway depends on: $agpl" >&2
  exit 1
fi

step "release builds: the relay, the gateway and the extension carry only what NOTICE lists"
built=$(mktemp -d)
sh/build.sh relay "$built/relay" >/dev/null
sh/build.sh gateway "$built/gateway" >/dev/null
sh/build.sh extension "$built/extension" >/dev/null
rm -rf "$built"

step "tsc"
node_modules/.bin/tsc -p .
node_modules/.bin/tsc -p web/page

# Claude Code refuses a whole hooks module for one line it does not accept,
# which no test sees; its validator runs where Claude Code is installed.
if command -v claude >/dev/null; then
  step "Claude Code plugin: Claude Code's validator accepts it"
  claude plugin validate claude-code/plugin >/dev/null || claude plugin validate claude-code/plugin
fi

step "web app: build the page"
(cd web/page && ../node_modules/.bin/vite build --logLevel warn)

step "round trip: TypeScript encodes, Go decodes"
node --experimental-transform-types --no-warnings sh/roundtrip.ts encode \
  | (cd relay && go run ./cmd/framedump) \
  | node --experimental-transform-types --no-warnings sh/roundtrip.ts compare

step "cases/e2e: regenerating them changes no file"
node --experimental-transform-types --no-warnings e2e/test/gen.ts --check

step "protocol, e2e, relay client, extension and web app: unit tests"
# e2e's include Noise against cases/noise/ and cases/e2e/channel.json, and
# the same files with every static key in Node's WebCrypto
# (e2e/test/noise-webcrypto.test.ts).
node --experimental-transform-types --no-warnings --test protocol/test/*.test.ts e2e/test/*.test.ts relay-client/test/*.test.ts extension/test/*.test.ts web/test/*.test.ts

step "mobile app: generate, analyze, test"
if command -v flutter >/dev/null; then
  sh/app.sh
else
  echo "skipped: needs flutter on PATH"
fi

step "notification extension: generate, swift test"
# It uses CryptoKit, which only Apple's platforms have.
if [ "$(uname)" = Darwin ] && command -v swift >/dev/null; then
  sh/notices.sh
else
  echo "skipped: needs swift on macOS"
fi

step "end to end: relay, pi with the extension, a client; the web app"
if command -v pi >/dev/null && command -v tmux >/dev/null; then
  echo "pi $(pi --version)"
  node --experimental-transform-types --no-warnings extension/test/e2e.ts
  node --experimental-transform-types --no-warnings web/test/e2e.ts
  # The launcher: a pi that only starts agents, kept in tmux session pirc.
  node --experimental-transform-types --no-warnings extension/test/launcher-e2e.ts
  # Other extensions' messages, widgets and questionnaire.
  node --experimental-transform-types --no-warnings extension/test/extensions-e2e.ts
  # What a release before the hosted relay does with host.json's
  # pirc-e2e: value, and answers kept across a /reload from it and back.
  node --experimental-transform-types --no-warnings extension/test/old-code.ts
  # The session model on a self-hosted relay: pircd's connection per pi,
  # today's clients and a v2 client.
  node --experimental-transform-types --no-warnings extension/test/selfhosted-model-e2e.ts
else
  echo "skipped: needs pi and tmux on PATH"
fi

step "end to end: Claude Code and Codex on fake models, driven from a client"
# Each real agent with PiRC, in folders of its own, on a fake model (no
# login, no cost). Claude Code: its permission prompt reaches the client and
# the answer runs. Codex: a prompt, its approval, a stop and a quit, all
# from the client.
fake_agents=""
command -v claude >/dev/null && fake_agents="approval"
command -v codex >/dev/null && fake_agents="$fake_agents codex"
if [ -n "$fake_agents" ] && command -v tmux >/dev/null && command -v go >/dev/null; then
  command -v claude >/dev/null && echo "claude $(claude --version)"
  command -v codex >/dev/null && echo "$(codex --version)"
  # shellcheck disable=SC2086
  node --experimental-transform-types --no-warnings extension/test/real-agents-e2e.ts $fake_agents
else
  echo "skipped: needs claude or codex, and tmux and go, on PATH"
fi

step "end to end: what every terminal program's adapter does, in each on PATH"
node --experimental-transform-types --no-warnings extension/test/terminals-e2e.ts

step "end to end: restarting, moving and renaming an agent's tab in Rex, tmux and herdr"
if command -v rex >/dev/null && command -v tmux >/dev/null && command -v herdr >/dev/null; then
  node --experimental-transform-types --no-warnings extension/test/relocate-e2e.ts
else
  echo "skipped: needs rex, tmux and herdr on PATH"
fi

step "end to end: launching through pircd, beside a pi in tmux and in Rex, and in the background"
if command -v pi >/dev/null && command -v tmux >/dev/null && command -v go >/dev/null; then
  node --experimental-transform-types --no-warnings extension/test/launching-e2e.ts
  if command -v rex >/dev/null; then
    node --experimental-transform-types --no-warnings extension/test/rex-e2e.ts
  else
    echo "skipped Rex: needs rex on PATH"
  fi
else
  echo "skipped: needs pi, tmux and go on PATH"
fi
