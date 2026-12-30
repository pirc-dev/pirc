# pirc-agy (experimental)

A plugin for the Antigravity CLI (`agy`): it puts your Antigravity
conversations on [PiRC](https://pirc.dev), beside your pi sessions. Follow
one from your phone or a browser as it is written, send it a prompt, a
file or one of its slash commands, stop a turn, answer its approvals and
its questions, switch its model and its mode, see its subagents and
background commands and stop them, and rename, compact, clear or quit it.

Experimental: the CLI offers another program no way into a conversation
its terminal runs, so the plugin reads the conversation from the CLI's own
files and types into the CLI's terminal. Neither is documented by Google,
and a CLI update can change them; the plugin then follows less, rather than
typing anything else.

Each person runs their own, unmodified Antigravity CLI, signed in their own
way. The plugin never reads, keeps or sends Google credentials; it uses the
CLI's plugin hooks, reads its conversation files, and types into its
terminal as the person would.

## What you need

- A PiRC account: the PiRC app on your phone (pirc.dev).
- Node 22.13 or later on your `PATH`.
- This computer on your PiRC account: through pi's PiRC extension
  (`/pirc join`), PiRC's Claude Code or Codex plugin, or `node
  bridge/join.mjs wss://relay.pirc.dev` from the installed plugin's folder.
- To drive a conversation, not only follow it: the CLI running in Rex,
  tmux or herdr, which PiRC can type into. In any other terminal PiRC shows
  the conversation and does not type into it.

## Install

In a terminal, with the address of the git
repository this folder is published in:

```
agy plugin install <marketplace-url>
```

The same command updates it. Every conversation you start in the
Antigravity CLI then appears in PiRC from its first prompt, and one PiRC
starts appears at once. `agy plugin uninstall pirc` turns it off.

## How it works

- `hooks.json` runs `bridge/hook.mjs` when a conversation starts
  and before each turn, which starts the conversation's bridge on its own
  when none runs and returns at once, and when a turn ends.
- No hook runs before an `agy`'s first prompt. One PiRC starts runs
  through a shell that starts `bridge.mjs --pending <its pid>` first, which
  shows it on PiRC at once, takes its first prompt from PiRC, and follows
  the conversation that prompt makes.
- The bridge reads the conversation from the CLI's store
  (`~/.gemini/antigravity-cli/conversations/<id>.db`), read-only, about ten
  times a second while a turn runs: replies appear as they are written,
  tool calls as they run, and what waits on you as it starts waiting.
- What PiRC's clients ask is typed into the CLI's terminal: a prompt
  while nothing waits on an answer and nothing is typed there, queued
  for after the turn (Enter) or sent at its next step (Alt+M) while a
  turn runs; Esc to stop, only while a turn runs; an approval or a
  question answered by the number the terminal shows for each choice,
  only while it shows it; `/model` to change model, after which the CLI's
  default model for new conversations is put back as it was; Shift+Tab to
  change mode, until the CLI's footer shows the one asked; `/rename`,
  `/compact`, `/clear` and `/exit` for those actions, and a slash command
  as typed, only while no turn runs; `/agents` or `/tasks` and `k`, with the
  cursor on its line, to stop a subagent or a background command.
- The bridge lists the CLI's slash commands as its menu shows them: its
  own, its workflows, and the skills of `~/.gemini/skills` and of its
  plugins. Those that open a menu or a dialog in the terminal are offered
  at the computer.
- Context used comes from the CLI's own figures in the conversation's
  store, as its `/context` shows them.
- A subagent runs in a conversation of its own, read as the session's is
  and shown as a task of it, not as a session. A command still running
  when its turn ends is shown as a background command.
- `/clear`, `/resume` or `/fork`, typed here or in the terminal, put
  another conversation in the CLI: the bridge sees which one it holds
  (its lock in `~/.gemini/antigravity-cli/presence/`), starts that one's
  bridge, and ends its own session as replaced by it.
- The bridge is one more pi to the computer's pircd: it reuses the PiRC
  extension's own code, so the conversation is announced, end-to-end
  encrypted and served as a pi session's is. It never connects to a relay
  itself: pircd does.
- `bridge/pircd.mjs` is the PiRC extension's pircd, the computer's one
  connection to the relay. A conversation starts it when none runs; it
  stops a minute after the last session has gone.
- `/rewind` in the terminal takes the rewound turns out of the
  conversation in PiRC as well; what follows branches from where it went
  back to.
- The bridge ends with the CLI.

## Limits

- Typing into the CLI (a prompt, a command, an answer, a setting) needs it
  in tmux, Rex or herdr; in a plain terminal its session is followed only.
