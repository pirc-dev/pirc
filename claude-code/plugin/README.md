# pirc-bridge (experimental)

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

- PiRC on this computer: pi with the PiRC extension 0.5.1 or later
  (`pi install npm:pirc-extension@0.5.1`), the computer joined to a PiRC
  account on a hosted relay, and pircd turned on: `"pircd": true` in
  `~/.config/pirc/host.json`, then a pi started once, which starts pircd.
- Node 22 or later on your `PATH`.

## Install

At the prompt of a Claude Code session, with the address of the git
repository this folder is published in:

```
/plugin marketplace add <marketplace-url>
/plugin install pirc@pirc-bridge
```

Installed for your user, every Claude Code session you start appears in
PiRC; installed for a project, only that project's. The status line says
"shared on PiRC". `/plugin disable pirc` turns it off.

A session shows in PiRC under its name (`claude -n`, `/rename`), else its
first message. If pircd is not running when the session starts, the
session joins PiRC within a minute of a pi starting it.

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
  announced, end-to-end encrypted and served as a pi's is. It never starts
  pircd or connects to a relay itself.
- A permission prompt or question shows in the terminal and in PiRC at
  once; whichever is answered first wins, and the other closes.
- A photo from PiRC is saved under the system's temporary folder and named
  in the prompt; Claude reads it with its `Read` tool, which may ask for
  permission.
- Cost is Claude Code's own estimate, as `/cost` shows it.

## Limits

- PiRC's apps still offer pi's own actions for these sessions (reload,
  clone, resume, clear, branches); the session refuses them.
- A permission prompt answered from PiRC is answered once ("Yes" or "No"),
  never "don't ask again".

## Source and building

The source is in PiRC's repository, `claude-code/` and
`extension/src/claude/`. `sh/build.sh claude-code <out-dir>` builds this
folder as published; `claude-code/build.sh` builds the bridge into
`claude-code/plugin/` for `claude --plugin-dir claude-code/plugin`.
`PIRC_LOG=<file>` logs what the bridge does; `PIRC_CLAUDE_TRACE=<file>`
records every line the hooks module sends it.

MIT licence (`LICENSE`); the third-party code the bridge carries is listed
in `NOTICE`.
