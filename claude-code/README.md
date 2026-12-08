# PiRC for Claude Code (experimental)

A Claude Code plugin that puts one Claude Code session on PiRC beside the
person's pi sessions: its conversation streams to PiRC's clients, and from
a phone or the web app the person can send a prompt or a photo, stop a turn,
answer permission prompts and questions, switch the model or the thinking
level, rename the session, compact it and read its cost and context.

It is off unless a person turns it on, by starting Claude Code with the
plugin (`--plugin-dir`, below). Nothing changes for anyone else: no relay,
client or protocol change, and pi sessions behave as before.

Each person runs their own, unmodified Claude Code, signed in with their own
account. The plugin never reads, keeps or sends Claude credentials; it uses
Claude Code's documented plugin interface (hooks modules) only.

## How it works

- `plugin/hooks/register.ts`, a Claude Code hooks module, starts the bridge
  when the session starts and tells it what the session does, one JSON line
  at a time: prompts, streamed text and thinking, tool calls and results,
  permission prompts, and whether the session is busy, waiting or idle. It
  carries out what the bridge sends back: a prompt (`$.prompt.submit`), a
  stop (`$.turn.abort`), a model or thinking level for this session only (a
  `turn.step` rewrite; the person's settings are never written), a rename,
  a compaction, an answer to a permission prompt or question.
- `bridge/bridge.mjs`, built from `extension/src/claude/bridge.ts`, is one
  more pi to the computer's pircd: it reuses the extension's `Host` and
  `Live` with a stand-in for pi's API, so the session is announced, sealed
  and served exactly as a pi's. It needs pircd on (`"pircd": true` in
  `host.json`) and an account the computer already joined; it never starts
  pircd or connects to a relay itself.
- A permission prompt or question shows in the terminal and on PiRC at once;
  whichever is answered first wins, and the other closes.
- A photo from a client is saved under the system's temporary folder and
  named in the prompt; Claude reads it with its `Read` tool, which may ask
  for permission.

## Trying it

Build the bridge, then start Claude Code with the plugin:

    claude-code/build.sh
    claude --plugin-dir <this repository>/claude-code/plugin

`PIRC_LOG=<file>` logs what the bridge does; `PIRC_CLAUDE_TRACE=<file>`
records every line the hooks module sends it.

## Limits

- The clients still offer pi's own actions (reload, clone, resume, clear,
  branches) for this session; it refuses them.
- Cost reads $0: the bridge does not price Claude's usage yet.
- Claude Code may scrub a value that looks like a secret from what a plugin
  sends, so tool results are matched to their calls by a key of the
  plugin's own, not by the call's id.
- Claude Code's hooks modules are new; their interface may change between
  releases.
