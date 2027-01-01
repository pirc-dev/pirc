<p align="center">
  <img src="https://pirc.dev/icon-192.png" width="72" alt="PiRC">
</p>

<h1 align="center">PiRC</h1>

<p align="center">
  <b>Your coding agent on your phone, whatever the model.</b><br>
  Every <a href="https://github.com/earendil-works/pi">pi</a> and Claude Code session on every machine, in one list.<br>
  Follow it, answer it, send the next prompt, and get a notification when it needs you.
</p>

<p align="center">
  <a href="https://apps.apple.com/app/id6830395005">App Store</a> ·
  <a href="https://play.google.com/store/apps/details?id=dev.pirc.app">Google Play</a> ·
  <a href="https://app.pirc.dev">Web app</a> ·
  <a href="https://pirc.dev">pirc.dev</a> ·
  <a href="https://pirc.dev/docs/">Docs</a>
</p>

<p align="center">
  <img src="https://pirc.dev/shots/phone-1-sessions.webp" width="250" alt="Every session on every machine, in one list, with the ones asking for you marked">
  <img src="https://pirc.dev/shots/phone-2-chat-tool.webp" width="250" alt="A turn streaming on the phone: the agent's text, its thinking and its tool calls">
  <img src="https://pirc.dev/shots/phone-3-question.webp" width="250" alt="pi asks a question and the phone answers it, with a note">
</p>

## What it does

- **Every session in one list.** Every pi and Claude Code session on every
  Mac and Linux machine you join, grouped by machine, with the ones waiting
  on you marked.
- **Follow a turn as it streams:** the agent's text, its thinking and its
  tool calls, as they happen.
- **Answer it from anywhere.** Questions and permission prompts come to
  your phone; your answer reaches the agent as if you had typed it at the
  computer.
- **Drive it.** Send prompts and photos, stop a turn, start a new session
  beside the others, switch the model or thinking level.
- **Know when it needs you.** A notification when a session finishes or
  asks something.

PiRC attaches to the agents you already run, in your terminal, in
[Rex](https://superlogical.com/rex), herdr, zellij, tmux or cmux. It doesn't run them
for you, and the terminal keeps working as before.

## Any model, any agent

- **pi, on any model.** pi signs in with the plans you already pay for
  (ChatGPT and Codex, GitHub Copilot, Google AI Ultra, GLM, Kimi, Grok and
  more), takes any API key (Gemini, OpenAI, OpenRouter…), or runs local
  models through llama.cpp or Ollama. PiRC is its phone app.
- **Claude Code**, through a plugin:
  [pirc-dev/pirc-claude](https://github.com/pirc-dev/pirc-claude)
  (experimental). It runs your own Claude Code with your own login, which
  PiRC never sees. PiRC isn't affiliated with Anthropic.

Both appear in the same list on the same account.

## Private by design

Your machines and your phone can't usually reach each other, so each dials
out to a relay. Nothing on your machines is exposed: no open port, no
tunnel, no VPN.

- **PiRC's hosted relay is end-to-end encrypted.** It passes your sessions
  on and can't read them. It can't add a device to your account either:
  only your phone can, and your machines check its signature. Built from
  libsodium and standard Noise patterns.
  [How it works, with pictures](https://pirc.dev/security/) ·
  [the design](docs/e2e.md)
- **Or run your own relay.** It's open source (AGPL), one Docker Compose
  file, and free. It isn't end-to-end encrypted, so run it on a machine you
  trust. [Self-hosting guide](docs/self-hosting.md)

```
 pi + PiRC ──────────┐                 ┌── iPhone, iPad, Android
 Claude Code + PiRC ─┼──►  relay  ◄────┤
 pi + PiRC ──────────┘                 └── any browser
```

## Get started

1. **Install the app** from the
   [App Store](https://apps.apple.com/app/id6830395005) or
   [Google Play](https://play.google.com/store/apps/details?id=dev.pirc.app)
   and make an account: one tap, no email, no password. The account is your
   phone.
2. **On each machine, add PiRC to your agent.**

   For pi:

   ```sh
   pi install npm:pirc-extension
   ```

   For Claude Code, at its prompt:

   ```
   /plugin marketplace add https://github.com/pirc-dev/pirc-claude
   /plugin install pirc@pirc-claude
   ```

3. **Join the machine:** run `/pirc join` in pi or Claude Code and scan the
   QR code with your phone. Its sessions appear.

A browser joins the same way: open [app.pirc.dev](https://app.pirc.dev)
and add it from the phone.

## Status

Live on the App Store and Google Play. The protocol is `v1alpha1` and may
still change; each release, tagged `vX.Y.Z`, has the relay and the web app
to download and the extension to install with pi.
[`docs/roadmap.md`](docs/roadmap.md) says what comes next, and
[`docs/design.md`](docs/design.md) what is decided and why.

Found a problem, or a weakness in the encryption?
[Open an issue](https://github.com/pirc-dev/pirc/issues), or report a
security issue privately ([`SECURITY.md`](SECURITY.md)). Pull requests
are not taken for now ([`CONTRIBUTING.md`](CONTRIBUTING.md)).

## Documents

- [`docs/self-hosting.md`](docs/self-hosting.md): your own relay and the
  extension, installed, upgraded and backed up.
- [`docs/web.md`](docs/web.md): the web app.
- [`app/README.md`](app/README.md): the mobile app, built from source.
- [`docs/gateway.md`](docs/gateway.md): the push gateway. Phones are woken
  through `push.pirc.dev`, which learns which relay woke which phone, and
  when, and nothing about your sessions.
- [`docs/design.md`](docs/design.md): the design, its decisions and the
  plan.
- [`docs/testing.md`](docs/testing.md): checking a change to the web app.

## Development

Needs Node 24 (with corepack) and Go 1.24; Flutter for the mobile app.

- `sh/check.sh` runs every check: Buf format, lint and breaking; code
  generation; Go vet and tests; that the push gateway links no AGPL code;
  TypeScript, and the web page's build; a Go/TypeScript wire round trip;
  the TypeScript unit tests; the mobile app's, when Flutter is on `PATH`,
  and its notification extension's, when Swift is; and two end-to-end
  tests (the relay, an interactive pi in tmux with the extension and a
  scripted fake model, and a test client; then the web app's server, used
  as a browser uses it), which need `pi` and `tmux`. Run it before
  pushing; GitHub runs it on every push too, with the mobile app's checks
  on macOS.
- `sh/generate.sh` regenerates the protocol's code from `proto/`; the
  output is not committed.

Layout: `proto/` (the protocol), `relay/` (the relay and the push
gateway, in Go), `protocol/` (generated TypeScript types), `e2e/` (the
hosted account's device list and its check, in TypeScript),
`relay-client/` (login and reconnection, shared by every TypeScript peer),
`extension/` (the pi package), `web/` (the web app), `app/` (the mobile
app, Flutter), `cases/` (test cases the clients share: the web and mobile
apps' client logic, notifications, and the hosted account's pieces),
`test/` (the end-to-end harness).

## Licence

Copyright Justino Ltd. Three licences, by part:

- **MIT** (`LICENSE`): the pi extension (`extension/`), the code it shares
  with clients (`proto/`, `protocol/`, `relay-client/`, `cases/`), the
  push gateway (`relay/cmd/pirc-gateway`, `relay/internal/gateway`) and
  everything else without a licence of its own.
- **AGPL-3.0 only**: the relay (`relay/cmd/pirc-relay`,
  `relay/internal/server`, `relay/internal/registry`,
  `relay/internal/hosted`) and the web app (`web/`).
- **GPL-3.0 only**: the mobile app (`app/`).

Each AGPL and GPL directory has its licence as `LICENSE`. `NOTICE` lists the
third-party code that releases carry, whose licences are in
`third_party/`. The name PiRC and its icon are covered by
[`TRADEMARKS.md`](TRADEMARKS.md), not by the licences.
