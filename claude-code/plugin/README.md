# pirc-claude (experimental)

A plugin that works with Claude Code: it puts your Claude Code sessions on
[PiRC](https://pirc.dev), beside your pi sessions: follow one from your
phone or a browser, send it a prompt or a photo, stop a turn, answer its
permission prompts and questions, switch its model or thinking level,
rename or compact it, and see its cost and context.

Experimental: it works with Claude Code 2.1.339's hooks modules, which are
new and may change between releases.

Each person runs their own, unmodified Claude Code, signed in with their
own account. The plugin never reads, keeps or sends Claude credentials; it
uses Claude Code's plugin interface only.

## What you need

- A PiRC account: the PiRC app on your phone (pirc.dev).
- Node 22 or later on your `PATH`.

pi is not needed. If you use pi with PiRC on this computer already, the
plugin shares its sessions through the same pircd, on the same account.

## Install

At the prompt of a Claude Code session, with the address of the git
repository this folder is published in:

```
/plugin marketplace add <marketplace-url>
/plugin install pirc@pirc-claude
```

Then, once per computer, unless it is on your PiRC account already:

```
/pirc join
```

It shows a QR code and a line of text: in the PiRC app, add a computer and
scan the code or paste the text. Within a few seconds of the phone's yes,
every Claude Code session on this computer is shared. `/pirc join --replace`
moves a computer to another account.

Installed for your user, every Claude Code session you start appears in
PiRC; installed for a project, only that project's. The status line says
"shared on PiRC", or why not. `/plugin disable pirc` turns it off.

A session shows in PiRC under its name (`claude -n`, `/rename`), else the
title Claude Code gives the conversation.

## How it works

- `hooks/register.ts`, a Claude Code hooks module, starts the bridge when
  the session starts and tells it what the session does, one JSON line at
  a time: prompts, streamed text and thinking, tool calls and results,
  permission prompts, and whether the session is busy, waiting or idle. It
  carries out what the bridge sends back: a prompt, a stop, a model or
  thinking level for this session only (your settings are never written),
  a rename, a compaction, an answer to a permission prompt or question.
- `bridge/bridge.mjs` is one more pi to the computer's pircd: it reuses the
  PiRC extension's own code with a stand-in for pi, so the session is
  announced, end-to-end encrypted and served as a pi's is. It never
  connects to a relay itself: pircd does.
- `bridge/pircd.mjs` is the PiRC extension's pircd, the computer's one
  connection to the relay. A session starts it when none runs, as a pi
  does; it stops a minute after the last session or pi has gone.
- `bridge/join.mjs` is the extension's join, which `/pirc join` runs. It
  writes the account beside `~/.config/pirc/host.json`, where pi's PiRC
  extension reads it too.
- A computer runs one pircd, which serves its pi sessions and Claude Code
  sessions alike: whichever starts first. The plugin's copies are built
  from the PiRC release in its version, so keep it as current as pi's
  extension: `/plugin update pirc@pirc-claude`.
- A permission prompt or question shows in the terminal and in PiRC at
  once; whichever is answered first wins, and the other closes.
- A photo from PiRC is saved under the system's temporary folder and named
  in the prompt; Claude reads it with its `Read` tool, which may ask for
  permission.
- Cost is Claude Code's own estimate, as `/cost` shows it, and is shown
  only where Claude Code is billed by the token (an API key or the Claude
  Console): on a claude.ai subscription, PiRC shows the context alone.

## Limits

- PiRC's apps offer what Claude Code takes from a client: stop, compact,
  rename and reload (`/reload-plugins`). pi's clone, resume, clear and
  branches are not offered.
- A permission prompt answered from PiRC is answered once ("Yes" or "No"),
  never "don't ask again".
- On a computer with managed settings, or an organization's Team or
  Enterprise login, Claude Code seats its own security plugin, which keeps
  permission prompts from every plugin a person installed, this one
  included. PiRC then says "a permission prompt Claude Code keeps from
  PiRC" and the prompt is answered at the computer. A session that ran
  while the computer had managed settings keeps that plugin until it
  restarts, even once they are removed.

## Source and building

The source is in PiRC's repository, `claude-code/` and
`extension/src/claude/`. `sh/build.sh claude-code <out-dir>` builds this
folder as published; `claude-code/build.sh` builds the bridge into
`claude-code/plugin/` for `claude --plugin-dir claude-code/plugin`.
`PIRC_LOG=<file>` logs what the bridge does; `PIRC_CLAUDE_TRACE=<file>`
records every line the hooks module sends it.

MIT licence (`LICENSE`); the third-party code the bridge carries is listed
in `NOTICE`.

PiRC is not affiliated with or endorsed by Anthropic. Claude and Claude
Code are Anthropic's.
