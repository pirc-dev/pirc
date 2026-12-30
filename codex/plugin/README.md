# pirc-codex (experimental)

A plugin for Codex: it puts your Codex sessions on [PiRC](https://pirc.dev),
beside your pi sessions: follow one from your phone or a browser, send it a
prompt or a photo, steer or stop a turn or queue a prompt for after it,
answer its approvals, switch its model, reasoning effort or plan mode, run
its commands and skills, rename or compact it, start a new chat or quit it,
follow its subagents and background commands and stop them, and see how
full its context is.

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
  takes the first answer; the others close. An approval offers Codex's own
  answers, its rules for a command or a network host included.
- Codex's questions to the person (plan mode's) are a form in PiRC,
  answered with the same message Codex's terminal sends; a plan is
  offered to carry out as the terminal offers it, and Codex's checklist
  shows as the session's plan. While the session's terminal shows its own
  plan question, a choice made in PiRC is made there.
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
- A prompt queued for after the turn goes into Codex's own queue, which
  the terminal shows too and runs when the turn ends.
- Codex's commands are listed as its terminal lists them. `/review` and a
  skill run from PiRC; those that change a setting or run an action (such
  as `/model`, `/compact`, `/rename`, `/new`, `/exit`) do that; those that
  open something in the terminal (such as `/status` or `/ps`) say so.
- A subagent is a task of its session, with its own log; stopping it
  interrupts its turn, as Esc does in the terminal. A command Codex left
  running in the background (its background terminals) is a task too,
  stopped as `/ps` stops it.
- New chat and Quit are typed into the session's terminal (`/new`, `/exit`),
  only while it is idle with nothing typed in it. A session no terminal
  shows quits by leaving PiRC, and starts a new chat, or a fresh chat that
  carries out a plan ("Yes, clear context and implement"), in Codex's
  server, with the session's model, effort, mode, approvals and sandbox. A
  new chat, from PiRC or typed in the terminal, takes the place of the
  session it left: at once when the terminal is in tmux, Rex or herdr,
  whose screen then shows the empty chat.
- The session leaves PiRC when Codex closes, archives or deletes its thread,
  and about a minute after its terminal quits, once Codex closes the thread
  no other client holds. A thread another client still holds (a terminal
  that resumed it, the Codex app) stays.

## Limits

- A Codex terminal started with `--no-daemon`, or with a configuration
  override (`-c`, `--enable`, `--disable`), runs its own app server rather
  than the shared one: its sessions are not shared. Codex says so in its
  startup warnings; `--model` and the other options keep it shared.
- A session is placed under its terminal (tmux, Rex, herdr) by the Codex
  process that names it, or, with several Codex terminals in one folder, by
  which screen shows its latest messages. Until one does, it shows without
  a place.
- For a session a terminal shows, New chat, Quit and "Yes, clear context
  and implement" type into that terminal, so they need it in tmux, Rex or
  herdr; with several Codex terminals in one folder, the one whose screen
  shows the session's latest messages.
- A new chat typed in a terminal PiRC cannot read (outside tmux, Rex and
  herdr, or one of several Codex terminals in one folder) is noticed when
  Codex closes the chat it left, a minute later.

## Source and building

The source is in PiRC's repository, `codex/`, `extension/src/codex/` and
`extension/src/agent/`. `sh/build.sh codex <out-dir>` builds this folder as
published; `codex/build.sh` builds the bridge into `codex/plugin/` for
trying it from there. `PIRC_LOG=<file>`, in the environment of the terminal
that starts Codex's app server, logs what the bridge does.

MIT licence (`LICENSE`); the third-party code the bridge carries is listed
in `NOTICE`.

PiRC is not affiliated with or endorsed by OpenAI. Codex is OpenAI's.
