# pirc-codex (experimental)

A plugin for Codex: it puts your Codex sessions on [PiRC](https://pirc.dev),
beside your pi sessions: follow one from your phone or a browser, send it a
prompt or a photo, steer or stop a turn, answer its approvals, switch its
model or reasoning effort for the next turn, rename or compact it, and see
how full its context is.

Experimental: it is a client of Codex's app server, which Codex marks
experimental and may change between releases.

Each person runs their own, unmodified Codex, signed in their own way. The
plugin never reads, keeps or sends Codex or OpenAI credentials; it uses
Codex's plugin hooks and app server only.

## What you need

- A PiRC account: the PiRC app on your phone (pirc.dev).
- Node 22 or later on your `PATH`.
- This computer on your PiRC account: through pi's PiRC extension
  (`/pirc join`), PiRC's Claude Code plugin, or `node bridge/join.mjs
  wss://relay.pirc.dev` from the installed plugin's folder.

pi is not needed. If you use pi with PiRC on this computer already, the
plugin shares its sessions through the same pircd, on the same account.

## Install

In a terminal, with the address of the git
repository this folder is published in:

```
codex plugin marketplace add <marketplace-url>
codex plugin add pirc@pirc-codex
```

The next Codex session asks you to trust the plugin's hook (Codex asks
again after each update): trust it, and every Codex session you start
appears in PiRC from its first prompt. `codex plugin remove pirc@pirc-codex`
turns it off.

A session shows in PiRC under the name Codex gives it.

## How it works

- `hooks/hooks.json` runs `bridge/bridge.mjs --hook` when a session starts,
  which starts the session's bridge on its own and returns at once.
- The bridge is a client of the app server a Codex terminal starts and
  attaches to (`$CODEX_HOME/app-server-control/`). It subscribes to the
  session's thread and carries out what PiRC's clients ask as Codex's own
  requests: a prompt starts a turn or steers the one under way, stop
  interrupts it, an approval is answered as the terminal would answer it.
- Codex sends an approval to the terminal and every client at once and
  takes the first answer; the others close.
- The bridge is one more pi to the computer's pircd: it reuses the PiRC
  extension's own code with a stand-in for pi, so the session is
  announced, end-to-end encrypted and served as a pi's is. It never
  connects to a relay itself: pircd does.
- `bridge/pircd.mjs` is the PiRC extension's pircd, the computer's one
  connection to the relay. A session starts it when none runs, as a pi
  does; it stops a minute after the last session or pi has gone. The
  plugin's copies are built from the PiRC release in its version, so keep
  it as current as pi's extension.
- A photo from PiRC is saved under the system's temporary folder and given
  to Codex as a local image.
- The session leaves PiRC when Codex closes its thread.

## Limits

- A Codex terminal started with `--no-daemon` has no app server to attach
  to: its sessions are not shared.
- A session is placed under its terminal (tmux, Rex, herdr) by the Codex
  process that names it, or, with several Codex terminals in one folder, by
  which screen shows its latest messages. Until one does, it shows without
  a place.
- PiRC's apps still offer pi's own actions for these sessions (reload,
  clone, resume, clear, branches); the session refuses them.
- Plans and diffs show as the tool calls that made them, not as plans and
  diffs of their own; Codex's own questions to the person
  (`request_user_input`) are not passed on yet.
- An approval answered from PiRC is "Yes", "Yes, for this session" or "No";
  Codex's rules for commands and network hosts are not offered.

## Source and building

The source is in PiRC's repository, `codex/`, `extension/src/codex/` and
`extension/src/agent/`. `sh/build.sh codex <out-dir>` builds this folder as
published; `codex/build.sh` builds the bridge into `codex/plugin/` for
trying it from there. `PIRC_LOG=<file>`, in the environment of the terminal
that starts Codex's app server, logs what the bridge does.

MIT licence (`LICENSE`); the third-party code the bridge carries is listed
in `NOTICE`.

PiRC is not affiliated with or endorsed by OpenAI. Codex is OpenAI's.
