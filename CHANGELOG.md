# Changelog

What each release changes for people running PiRC. A release is the
relay, the web app and the pi extension, built from one commit
(`docs/self-hosting.md`); what the apps gain from it is said with it.
Upgrade the relay first, then the rest (Upgrading, in the guide). A
release that needs its parts upgraded together says so here.

## Unreleased

- Extension and pircd: agents running in cmux are found, named by their
  cmux workspace and tab, and opened beside, read, typed into, renamed,
  restarted and moved, running on, to another workspace, as in Rex, tmux,
  herdr and zellij. A new agent opens in a new tab of its workspace.
  pircd reaches cmux only when cmux's socket mode is `automation` (in
  cmux's settings, or `"automation": {"socketControlMode": "automation"}`
  in `~/.config/cmux/cmux.json`), since cmux otherwise lets only
  programs started inside it control it; pircd says so when refused.
  `"launch": "cmux"` in host.json keeps to it. Upgrade pircd with the
  extension: an older pircd takes an agent in cmux as in no terminal
  program.

- Extension and pircd: agents running in zellij are found, named by
  their zellij session and tab, and opened beside, read, typed into,
  renamed, restarted and moved as in Rex, tmux and herdr. A new agent
  opens in a new tab of the session, or as a pane in its current tab
  when no one has the session open, since zellij then makes no tab. A
  move to another zellij session starts the agent again there: zellij
  moves no pane between sessions. `"launch": "zellij"` in host.json
  keeps to it. Upgrade pircd with the extension: an older pircd takes an
  agent in zellij as in no terminal program.

- Extension and pircd: a pi-subagents agent's conversation is its
  child's log, read from the session file the agent works in, live as
  it works and after it ends: the task first, then each step, a message
  sent to it once it was read. Agents that ended stay as the session's
  children, with how and when they ended, their tools and cost, and the
  reply that went back (the newest 30, across reloads). pi-subagents'
  "finished" notice names the agents it is about. Clients that do not
  yet show ended children are not sent them. Upgrade the extension and
  pircd together: this is the session model's minor 7.
- Extension: a subagent pi-subagents runs no longer takes over what PiRC
  hears from the session's other extensions. Its tasks and background
  work stay listed while they run and go when they end, rather than
  vanishing at once or staying listed as running after they finished,
  and their Stop still reaches them.
- Extension: with pi-subagents loaded, its own agent list and FleetView
  widgets and its "running agents" status stay in pi's terminal: clients
  show its agents as the session's tasks already, so they no longer show
  twice.
- Web and app: pi-subagents' notice that agents ended is a line per
  agent ("✓ scout finished", "✗ linter failed"), with each one's result
  on a tap, rather than its XML for the model.
- Extension: a model call that fails because pi was updated on disk
  while the session ran ("Cannot find module" for one of pi's own parts)
  says so, and to restart the session, rather than the module's path.
- Extension: pi's /mcp manager is answered from clients on pi 1.11 and
  1.12 too, as on 1.10.
- Claude Code: a permission request names the folder the session runs
  in, and no longer repeats its command above the command.
- App: a dialog only pi's terminal can answer offers Stop turn only
  while a turn runs; pi's /mcp manager runs with none.
- App: after the relay connection comes back, the sessions watched off
  screen are watched again, so a question on a row stays answerable
  without its chat opened.
- Web and app: a chat open when its computer's pircd restarts (an
  upgrade) is followed again once its agent is back, so a message sent
  to it shows as delivered, with its reply, and not "Not sent".
- App: a session watched off screen is watched again after its pircd
  restarts, so its questions stay answerable from its row.
- An agent stopped at a question in its terminal before it connects
  (Claude Code's "trust this folder", a sign-in, an update) shows in the
  app and the web app, under its computer and in the sheet that started
  it: its terminal's screen as plain text, keys to answer it (Enter,
  Escape, the arrows, Tab, a number, y or n, or a line of text), and its
  session in its place once it connects. One that exits there shows as
  ended with its last screen; after 15 minutes PiRC stops waiting and
  says so. For launches, resumes, restarts and moves through Rex, tmux
  and herdr; keys go only to the pane opened for that launch, never to
  another pane given the same ID after its multiplexer restarted, nor to
  a shell the agent has exited back to.
- A launch from the app or the web app that names no launcher opens where
  the computer's `launch` setting says (beside the agent in Rex, herdr or
  tmux, or its own command), rather than always in Rex.
- pircd with no pi reporting launches agents into the account it serves
  rather than the default one.
- pi: other extensions' background work shows as the session's children,
  with Stop, through a small contract on pi's event bus
  (`background:started`, `:ended`, `:list` and `:stop`; docs/design.md,
  "Background tasks from any extension"): a command an extension waits
  on, processes it watches, a timer that will wake the agent. A `/reload`
  keeps them listed while extensions send them again; a Stop during one
  is refused rather than ending pi, as it could for pi-subagents' agents
  too; at most 50 show per session.
- pi: `/session`, `/export` and `/copy` run from the app and the web app.
  `/session` shows the session's file, message counts, tokens, context
  use and cost, as pi's does, in a sheet that copies it. `/export` writes
  the session as pi's HTML, or as JSONL for a path ending `.jsonl`, on the
  computer (in the session's folder unless a path says otherwise), and
  says where. `/copy` copies the latest reply to the device's clipboard.
  An action's answer comes back to the one who ran it alone
  (`Accepted.text`, in both protocols).
- Links to files: a link in a reply to a file on the computer (a path,
  absolute, under ~/ or in the session's folder, as agents write them, or
  a file: URL) opens the file from there, for a session of any agent.
  pircd reads it (ItemDetail part 6) a piece at a time; the web app draws
  Markdown, shows text and code highlighted, images and PDFs, and offers
  anything else, or anything big, to download; the app shows Markdown,
  text and images. Any file the computer's user can read opens: every
  client already has full control of the computer. Only regular files: a
  folder or a FIFO is refused, saying so. A computer whose pircd is older
  says to update it. Before, such a link on the web app went to a page
  that does not exist.
- `/export`'s HTML opens on the branch the session is on, also after
  going back or `/tree`, and is made from a copy, never the file pi is
  writing; an export that takes over 30 seconds says so. An unclosed
  quote in its path means the default path, as in pi. The app's store
  builds before minor 6 show `/session`, `/export` and `/copy` as done at
  the computer rather than doing nothing.
- Links to files: PDFs open in Safari and on iOS (the page may now be
  framed by itself, `frame-ancestors 'self'`, so its own PDF frame is
  allowed). pircd reads files without blocking, two at a time, each piece
  within 20 seconds, so a file only in the cloud or on a stalled disk
  cannot hold its other sessions. A file changed or cut short while it is
  read is read again whole, never mixed. A big download no longer copies
  the whole file in memory, stops when the view closes, and says why if
  it fails. A link to a heading in a Markdown file goes to it; a range
  like `file.ts:10-20` opens the file; Markdown over 512 KiB is shown as
  plain text; a picture a Markdown file links to shows its words. Linux's
  `/proc` files show their contents. The app stops reading a file when its
  view closes and shows big pictures and texts without holding the phone.
- pircd: a message's files can come to 512 MiB (from 20 MiB). pircd
  writes each upload to disk as its parts come, and keeps it 15 minutes
  after its last part, so an app paused part way carries on from its last
  part answered; a part sent again is accepted again. A file the
  computer's disk has no room for is refused, saying so. The agent gets a
  file by its path (local version 5); photos still come inline, up to
  20 MiB together, and a bigger one as a file. Every file to an adapter
  from before this release still comes inline, 20 MiB at most: it needs
  updating to take more. pircd's uploads and the files agents get live
  in /var/tmp on Linux (unless TMPDIR is set), not in /tmp, which is
  often memory. Apps and the web app set their own
  limit.
- Claude Code: a message's files of any kind reach Claude, not only
  photos. Each is kept where pi keeps a client's files (private to the
  user, swept after a day) and named in the prompt by its path, which
  Claude reads with its own tools; the chat shows it by name.
- pircd: a session's info says what it is doing now, for a list: its
  newest tool call still running, by kind and in a line (SessionInfo
  `doing`, and `doing` on today's announcements), changing at most every
  two seconds. Nothing to change in an agent's adapter.
- App: a message's files go up to 512 MB together, to a computer on the
  session protocol v2, and a video can be chosen from the photos, sent as
  it is with a picture of its frame. Files are read from disk as their
  parts go, four parts in flight, never whole into memory. A message's
  files keep going while other sessions are open and, while iOS gives the
  time, in the background; when the connection goes they pause and carry
  on from what the computer took, by themselves, for up to 30 minutes.
  Pending messages carry each file's progress for the views. A computer
  that takes files as AttachmentChunks keeps its 10 MB.
- Android app: the lock in Settings is named for what the phone asks
  with: "face unlock" or "a fingerprint" when it has only that one, and
  "the phone's unlock" when it has both or no strong biometric. It said
  "a fingerprint" on every Android phone.

- pircd, app and web app: a session read on one device is read on all of
  them. The computer keeps one read mark per conversation (pircd's
  `read.json`), across a resume and its own restarts, and every device
  shows it; opening a chat, a reply coming while it is shown, and Mark as
  read or unread set it. A page or app in the background no longer marks
  what arrives as read. Older apps and computers keep their own marks as
  before.
- App: a session's thinking levels are its own on today's model, so a
  Claude Code session's model sheet offers its efforts (low to max), not
  pi's levels, which it refused.
- App: asks for a rating with the system's own prompt, after a turn that
  ends well with its chat open, from the third day of use, at most once
  a version; the App Store and Play decide whether it shows.
- pircd: an upload's parts may be up to 896 KiB, what a frame holds, not
  256 KiB, so the store app's 512 KiB parts are taken.
- App and web app: files and pictures go in parts of 256 KiB, as
  session.proto says and pircd takes; parts of 512 KiB were refused, so
  any file or picture over 256 KiB failed with "an upload's parts are
  256 KiB at most".
- App: the "/" menu on a session of today's model lists every command
  with how it runs (an action such as /reload runs when picked, a
  command only the computer runs says so), as the web app's does, and a
  typed "/name args" goes as typed, for the session to resolve.
- App and web app: pictures in a message go to the computer ahead of it,
  as files do, so a message with pictures over 1 MB in all is no longer
  refused with "the channel closed". A message still too large for one
  frame is refused as such, without ending the connection, and a reply
  lost to a dropped connection says so.
- Protocol: an old-protocol client can ask for every command a session
  lists, with how each runs from afar (ListCommands `all`), for a "/" menu.
- App and web app: a session quit and resumed on its computer (claude
  --resume, pi --session) is the same session: a chat open on it follows
  it into the new process, however long it was gone, and the list keeps
  one row for it, and keeps its read mark and draft.
- App: a session whose turn ends while its chat is open is no longer
  marked unread when you go back to the list.
- Relay, web app and apps: a browser or phone that leaves the account
  tells the relay, which refuses its key from then on, and the account's
  phone takes it off its list by itself.
  Upgrade the relay first; until then, leaving works as before.
- Claude Code plugin: a Claude Code session can be quit from PiRC, as
  /exit does at its terminal, once no turn is running.
- App: the iOS and Android apps speak the session model by default, as
  the web app does, so a computer that serves it shows its sessions in the
  agent's own terms; a computer with an older extension or a self-hosted
  relay is reached as before.

## 0.7.0 (2026-12-16)

- Extension: with the session model, what @tintinweb/pi-subagents runs
  beside a pi session shows with its background tasks: each subagent it
  started, and each SubagentWorkflow run as one task, until it ends. A
  subagent can be stopped or sent a message from a client; a workflow
  run is stopped at the computer.
- Extension, web app and app: with the session model, an agent running in
  Rex, tmux or herdr can be restarted from its actions, stopped and
  started again on the same session in its terminal, or moved to another
  Rex session, tmux session or herdr workspace of the computer; and
  renaming a session from a client renames its tab or window when the
  agent is alone in it. A restart starts the agent with your `"agents"` arguments in
  host.json, as PiRC's launches do, not the ones it was first started
  with. Needs pircd launching (the default) and agents on this release.
- Extension: Claude Code started from a client (New agent) announces its
  launch, so the client opens its chat once it connects, as it does pi's.
- Extension: a Claude Code session's history shows parallel tool calls as
  they came live, the calls and then their results, not each call's result
  after it.
- Extension: the session model is on by default; `"model": false` in
  host.json (or `PIRC_MODEL=0`) turns it off. Apps from before the model
  keep working with it on. On a relay of your own, pircd now carries the
  computer's sessions, each pi on a connection of its own, still in
  today's protocol.
- Extension, with the model on, for apps from before it: a session's
  token counts in its stats; a fork or clone shown as one, not as a
  resume; a past session found by its own ID; a request the agent cannot
  take while it works refused as busy, and an already compacted session's
  refusal said as such; the answer to the request that replaced a
  session (/new, a clone) delivered; going back in pi's tree with a
  summary shown at once; each question's note in a questionnaire's
  answer kept; a request ID used in one session no longer refused in
  another; and answers a pi kept for repeats honoured after a /reload
  into this release.
- Extension, on a relay of your own with the model on: a computer
  waiting for approval says so ("pirc: awaiting approval"); one removed
  from the relay records it and stops asking to join, until
  `/pirc enrol` again, which brings pircd back; `/pirc status` shows the
  host's key and label.

## 0.6.0 (2026-12-12)

- Extension: the session model, which describes a session in the
  agent's own terms, whatever the agent (protocol v2). It is off by
  default and changes nothing until turned on: `"model": true` in
  host.json (or `PIRC_MODEL=1`), on the hosted relay. With it on, pircd
  holds each session's state and gives today's clients what they read
  now, while the web app and the apps read the session itself: the
  agent's own settings, questions and permission prompts as it words
  them, what only the computer can answer shown and not offered, its
  subagents and background tasks with Stop, its notices and usage
  limits, and its history paged in from the start. A relay of your own
  carries today's protocol only, model or not.
- Extension: with the model on, one pircd serves the computer, the
  newest installed: each release puts its pircd in a shared folder, and
  a running pircd hands over to a newer one. A pircd restarting holds
  its lock until the new one listens, and a pircd started by a Claude
  Code session outlives it.
- Upgrading: the parts move in any order. The relay is unchanged, and
  apps from before the session model keep working with it on.
- Claude Code: a plugin, experimental, released on its own from the
  `pirc-claude` marketplace, puts Claude Code sessions on PiRC beside
  pi's, through the same pircd; pi is not needed. From a client: follow
  a session, send it a prompt or a photo, answer its prompts, questions
  and permission prompts, stop a background task (a shell, subagent,
  monitor or workflow, each with when it started), see the effort level
  and its name (a rename during a turn shows at once), and files the
  agent sends you as a "Sent to you" card. History up to 32 MiB comes in
  parts. A session on a claude.ai subscription shows no cost. Its
  sessions say where their terminal is, so the apps group them with the
  computer's others, and Reload runs `/reload-plugins`. A history
  holding U+2028 or U+2029 no longer keeps a session out of PiRC.
- Web and apps: each session shows its agent's mark (pi's or Claude
  Code's) in its row and its chat, and the chat's words name the agent.
- Web and apps: a run of tool calls opens out of the chat, beside it on
  a wide screen and from the bottom on a phone: a line for each call
  saying what it did and how it went, opened to its command, changes or
  output, each with Copy; Copy all takes the run as Markdown. A call the
  agent describes shows its description over its command.
- Web and apps: a photo too big to come with its message is fetched
  apart, and a photo sent stays shown while it is fetched.
- Web and apps: the chat header always shows how full the context is,
  as a ring; background tasks are one line above the box, opening a
  sheet with how long each has run; a message no person sent (a notice,
  another session's message) is a quiet line; a long unbroken word wraps
  rather than scrolling the chat sideways.

## 0.5.3 (2026-12-09)

- Extension: pircd is on by default: on a hosted relay the pis of a
  computer share one relay connection and one channel per client.
  `"pircd": false` in host.json (or `PIRC_PIRCD=0`) turns it off, and the
  pis connect by themselves as before. With it on, `"launch"` in
  host.json says how new agents open, and the `pirc:launcher` event is
  ignored; `/pirc launcher on` keeps pircd running from login, also on a
  self-hosted relay, and a computer with the launcher from before pircd
  is moved to it by its next pi.
- Extension: pircd's messages that reached a channel the relay had just
  closed, as when a client goes mid-stream, are logged as one line
  saying so, rather than "relay: no such channel" for each.

## 0.5.2 (2026-12-09)

- Extension: a hosted computer's sessions say which requests they take,
  as on a self-hosted relay, so a client leaves out what a session does
  not do (a pi that only starts agents, or another kind of session)
  instead of offering it and showing the refusal.
- Extension: a session's announcement has its latest message, the
  person's or a finished reply, and when it was written, so the session
  lists show it under every session's name without fetching each one's
  history. The app reads it; a computer on an older release still shows
  it only for the sessions whose history a client has fetched.
- Web and apps: New agent asks the name first, which becomes the
  session's name in the list as well as its window's; its folder is one
  line, whose Change searches the computer's folders (the five used last
  first) or takes a path, checked there; where it opens is said, as a new
  window in tmux or Rex or a tab in herdr, and changed only when there is
  a choice.
- Extension: Rex support. A pi running in Rex shows its Rex session and
  tab in the apps, and new agents open beside it as Rex tabs, in the
  background, named as asked, by Rex's IDs, so renaming a session or
  moving a tab changes nothing. Where Rex, herdr and tmux are all present,
  Rex comes first; Rex counts only when pi really runs in that Rex block,
  not in a tmux or herdr started inside Rex.
- Extension: with pircd on, the `launch` setting takes `"rex"`, and
  `"auto"` opens new agents with no group in a background Rex session
  `pirc` when a Rex server answers, before tmux's. PiRC never starts a
  Rex server. A new agent gets `REX_SERVER`, so it finds the server it
  opened on.
- Extension: pis report their Rex block to pircd (local version 3, new
  fields). A pircd from before this release takes such a pi as in no
  multiplexer until a pi starts the newer one.

## 0.5.1 (2026-12-05)

- Extension: a pi using pircd no longer shows "pirc: connecting" while
  it is online through pircd.

## 0.5.0 (2026-12-05)

- Extension: a new agent asked for in a folder whose name holds
  `#(...)` no longer has tmux run that as a command; the folder is opened
  as named.
- Extension: with pircd on, pircd does all launching. Pis report what
  launching beside them needs (local version 3); pircd answers `launch`
  and folder checks itself and asks a pi for past sessions. The `launch`
  setting in host.json picks how: `"auto"` (beside the group in tmux or
  herdr, else a background tmux session `pirc`), `"tmux"`, `"herdr"`, or a
  command of your own, run with the request as JSON (docs/design.md,
  section 4). Without tmux, clients are told why a new agent is
  unavailable. The `pirc:launcher` event is retired with pircd on.
- Extension: with pircd on, the launcher is a setting, `"launcher": true`
  (`/pirc launcher on`): a login item per account folder keeps pircd
  running, which starts agents with no pi running, also on a self-hosted
  relay, and on a hosted relay without host endpoints. Older apps start
  agents through it too. Turning pircd off later keeps it, pircd then
  running only to launch; only `/pirc launcher off` removes it. A launch
  runs once, also when pircd restarts during it. A computer with the
  launcher from before pircd is moved to it by its next pi, keeping the
  old launcher if the move fails. `PIRC_SERVICE_MANAGER=none` keeps pis
  away from the service manager.
- Protocol: `SessionAnnouncement.launcher_unavailable` says why a machine
  cannot start agents.
- Extension: pircd, the computer's one endpoint on a hosted relay, can be
  tried with `"pircd": true` in host.json (or `PIRC_PIRCD=1`). Pis start
  it, share it and replace it if it crashes or hangs, and it exits a
  minute after the last pi has gone. It holds the computer's one relay
  connection and one channel per client, carrying every pi's sessions;
  updating or restarting it keeps them listed. A relay from before host
  endpoints gets the pis connecting directly, as before. `/pirc status`
  shows it, and `/pirc pircd restart` replaces it. Off by default.
- Protocol: a channel to a computer's host endpoint carries its pis'
  sessions, each frame naming its pi; clients watch the sessions whose
  broadcasts they want (at most eight), and ask a session's history
  again when told to resync. Shared cases are in `cases/channel/`.
- Hosted web app: a computer running pircd is reached by one channel
  for all its pis, so the cap of eight channels no longer limits how
  many pis show. The session being viewed and the last ones viewed
  before it, up to eight per computer, stream live; another catches up
  on its conversation when opened. Pis connecting directly are reached
  as before.
- Hosted web app: a computer that cannot start agents says why (such as
  tmux not installed), and New agent shows as unavailable there with it,
  as it does for a computer offline.

## 0.4.2 (2026-12-03)

- Hosted web app: with more than eight pis running, every session now
  opens; those past the eighth showed only their name, and stayed on
  "Loading the conversation". The session being viewed always gets a
  channel, taking the slot of the one used longest ago.
- Extension and hosted web app: the session list shows each session's
  model with its provider, its terminal, and the button for a new agent
  without a channel to every pi. The extension seals these with the
  rest of the session's summary; from older extensions the list shows
  what it did before.

## 0.4.1 (2026-12-03)

- Extension: a new agent opens when Node or pi has been upgraded since
  the pi starting it began (as Homebrew does); it used to close at once,
  and the client waited 45 seconds for it. A new agent that cannot start
  at all, or closes as soon as it starts in tmux, now fails the launch at
  once, saying why.
- Extension: `/pirc join` shows its QR code whole in pi's terminal; pi cut
  it after ten lines, so it could not be scanned. Where the terminal is
  too narrow for it, it says how wide it needs to be.

## 0.4.0 (2026-12-02)

- Web and apps: plan mode's proposed plan shows whole in the chat, as a
  card headed "Proposed plan", above its question of what to do next.
- Web and apps: a widget whose lines are set in under its first, as
  pi-subagents draws one agent, folds from that line too; blank lines a
  widget draws at its ends are left out. A dialog only pi's terminal can
  answer offers Stop turn, as everywhere else.
- Web and apps: a questionnaire (ask_user_question) is asked a question
  at a time, with a step for each, Back and Next, a single choice moving
  on by itself, "Recommended" as a badge, and Send saying what is still
  unanswered.
- Web and apps: another extension's message in the chat is a card of its
  own, and a long one, such as a background agent's result, is folded
  to its start with Show all.
- Web and apps: other extensions' widgets each show as their own card,
  their status signs in colour and a tree's first line a heading that
  folds it; widgets pi shows below its input, and the footer's status
  texts, as chips, go under the message box.
- Web and iPad: with nothing open beside the list, the pane lists the
  sessions waiting for you, those asking first, each opening its chat.
- Web: on a computer the list takes one Tab stop, with the arrow keys
  inside it, and the first Tab offers "Skip to the chat"; the list and
  the chat are landmarks for screen readers.
- Web: on a phone the composer says "Working · 27m" rather than a bare
  timer.
- Web and apps: "Stop turn" wherever the turn is stopped, "Quit pi"
  where pi is ended, and a row's Quit pi says "stop the turn first"
  while pi works rather than greying silently.
- Web and apps: the model picker marks the current model with a check
  before its name and keeps its context size.
- Web: signing in, adding a browser and the hosted client's join look
  the same in every look: Native's, one centred column under the app's
  icon, the action under the title on a computer.
- Web: Cockpit's counts at the top of the list say their words ("✓4
  new"), and a group's symbol counts say theirs on hover.
- Web and apps: plainer words. A machine with no agents reads "No agents
  yet · Start one"; where a new agent opens reads "laptop › work", as the
  chat's path does; the new agent's name field is labelled Name; Keys is
  Keyboard shortcuts; on the web, Look and Appearance are Style and Light
  or dark.
- Web: the chat header's host and group links are 44 by 44 pixel
  targets on a phone.
- Web and apps: the chat header's figures read "61% context · $1.84",
  and a tap on them explains both; a host's or group's total reads "2
  sessions" rather than a bare number.
- Web: the browser tab says what is open, and how many sessions are
  asking or have news: "(2) docs · PiRC", where every tab read "PiRC".
- Web: what other pi extensions show reaches the web app, as it does the
  apps. A message one puts in the chat, such as a background agent's
  result, shows under its kind; their widgets (a todo list, running
  agents) and status texts ("plan mode") sit over the message box; and
  rpiv-ask-user-question's questionnaire is answered in place, each
  question's options picked or answered in your own words, with a note.
- Web: Enter sends on an iPad or phone with a hardware keyboard, and
  Shift+Enter makes a new line, as in the apps; it made a new line there,
  leaving Cmd+Enter to send. While the screen's own keyboard is up, its
  return key still makes a new line.
- Android: Settings' choices (Ask again after, Appearance) are
  Material's segmented buttons, the chosen one filled, and section and
  host titles are set as Android's own lists set them, in the accent as
  written, not in iOS's capitals. iOS is unchanged.
- Web: Settings beside the list has Done at its top, a way out besides
  Esc, choosing a session or the gear again.
- Web and the apps: an ended session's chat keeps its name, marked
  Ended, instead of "Session ended", and Resume in a new agent opens a
  pi in its folder that picks up the conversation in one step. It was
  New agent here, then Resume in the new agent's actions.
- Web and the apps: "Dismiss and stop" on pi's question is red and asks
  first ("Stop pi's turn?"). One tap, easy to make by mistake near the
  header, ended pi's turn.
- Extension: what other pi extensions show reaches clients. A message
  one puts in the chat, such as a background agent's result, is in the
  chat, live and in its history. Their widgets (a todo list, running
  agents) and status texts ("plan mode") are sent as they change, as
  text. And the questions of rpiv-ask-user-question's
  `ask_user_question` can be answered from a client: each question's
  options, your own words and notes. The web app and the apps show
  them as they are updated for it; until then they leave them out.
- Extension: pi-plan-mode's questions can be answered from a client,
  in the same questionnaire card, where before only pi's terminal
  could ("pi asks in its terminal"). So can its "Proposed plan ready.
  What next?": Implement here, Save for later, Stay in Plan mode or
  Discard plan and exit.
- Web and the apps: Settings, at the top of the list, is a gear (the
  system's own in the apps), not two sliders, which beside the count
  pills looked like one more filter.
- Web and the apps: finished sessions are "new" everywhere. The apps'
  search field, showing only those, said "Search 1 done session"
  beside the "1 new" pill, and the web's list title was read aloud as
  "4 done".
- Web and the apps: in the sessions list, a screen reader says a row's
  title first, then its status and how long ago ("4 minutes ago", not
  "4m"), then the window, cost and context; it said the title after
  them. A host's or group's fold says its counts ("ci, 1 working, 2
  sessions"), which "Fold ci" hid.
- Web and the apps: a screen reader says who wrote each message in a
  chat, "You" before yours and "pi" before its replies. Only their
  place on the screen told them apart.
- Web: in Windows' high contrast mode the controls keep their shape.
  The Notifications switch, which disappeared, is outlined with its knob
  showing, and on in the highlight colour; the chosen Look and
  Appearance are highlighted; buttons, your messages, menus and notices
  are outlined.
- Web and the apps: while pi works the message box says "Message pi
  now", and once something is written, the line with Stop says how to
  queue it instead: "Hold Send to queue" on a touch screen,
  "Right-click Send or ⌥↩ to queue" (Alt+Enter) with a mouse. It said
  "Steer, or hold to queue", wrong with a mouse.
- Web and the apps: a question's code, such as the command an auto-mode
  ask is about, wraps onto as many lines as it needs, so the whole
  command shows above Yes rather than being cut off at the box's edge.
- Web on an iPhone: with the keyboard up, the chat keeps its header and
  the message box sits on the keyboard, rather than the whole page
  sliding up under the status bar with a gap above the keyboard; and once
  the keyboard goes, the page fills the screen again, rather than staying
  short with a black band where the keyboard was.
- The apps: a join link opened from outside (the camera, a tap) asks "Join
  this relay?", naming it, with a Join button, rather than filling in the
  link field and waiting for "Join with the link"; and "Leave and join"
  joins the other relay at once.
- Web and the apps: a table wider than the screen fades the column cut at
  its edge, and says under it how many columns are out of sight ("3 more
  columns"), which scrolls to them; the faint shadow was easy to miss.
- Web, and the apps with a hardware keyboard: the number keys pick a
  question's options, 1 to 9, as the numbers on them suggest, unless
  you are writing its note.
- Web: the message box shows when it has the focus in every look, its
  border or a ring in the accent, as the answer box to pi's questions does.
- Web: a message of yours is no longer a button holding its images' and
  files' buttons; a click on it still offers going back or forking from
  it, and the keyboard and screen readers have a button of its own after
  its text.
- The installed web app's launch screen on Android is light or dark as the
  page was when it was installed (Chrome updates it if that changes), not
  always black.
- In the session list, a session's cost and context meter sit on the line
  above its title, by its window's name, so that on a phone the title has
  the row's width but the time. Web and apps.
- The list's top count of sessions finished since last opened says "new",
  as the hosts' and groups' counts do, rather than "done". Web and apps.
- Settings › Appearance: light or dark whatever the system is set to, or
  following it (the default), kept on each device. Web and apps.
- Mute one session's notifications, on every phone and browser, from its
  row's menu or the chat's: pi keeps it with the session, so a reload or
  a resume keeps it, and wakes no phone for it; a muted row shows a
  crossed-out bell. Needs the pi extension from this release. Web and apps.
- `/pirc join` joins the hosted relay at `wss://relay.pirc.dev`, no
  longer the test relay; `/pirc join wss://hosted-test.pirc.dev` still
  joins that one.
- Find in chat: from the chat's actions, or ⌘F (Ctrl+F) with a keyboard,
  search a conversation's messages and replies, every match highlighted,
  stepping from the newest back. Web and apps.
- The message box grows with a long message to two fifths of the screen
  above the keyboard, not about eight lines, then scrolls; on a phone on
  its side it stays short. Web and apps.
- A machine with no pi running can start agents, once its launcher is on
  (`/pirc launcher on` in pi there): it stays in the list as "No agents ·
  Starts new agents", with + and a page whose New agent starts one in a
  folder of its saved sessions or one typed, which the machine checks as
  you type. While it is away the list says since when. Its page says when
  a newer PiRC is out. Web and apps.
- On a big screen, code, tool output and tables too wide for the chat's
  column now spread beside it, as far as their longest line needs; the
  words stay at a reading width. What is still too wide, on a phone most
  of all, opens full screen: code and tool output now, as tables did.
  Web and apps.
- A session's row has a menu, so you need not open its chat: Mark as
  read or unread, Rename, New agent beside it, Stop the turn and Stop pi.
  Hold the row on a phone, right-click it, or on a computer use its ⋯ or
  Shift+F10; in the apps a screen reader lists the same as the row's
  actions. In the apps, swipe a row right to mark it read or unread and
  left for Stop pi and More.
- The screen's keyboard goes away when you drag or tap the chat, as in a
  messaging app: an iPhone's has no key for it. Web and apps.
- The chat header's path works: tap the machine or the tmux session
  (`studio › work`) for its list, beside the chat on a wide screen; the
  window and folder after it are set apart with dots. Web and apps.
- New agent is by the counts on every list, the whole list and each
  host's included, not only on a group's page. Its sheet says where the
  new pi opens, beside which running pi (the most recent that can), with
  Change to pick another tmux session or herdr workspace, and names the
  machines where none can, since only a pi already running there opens
  one. Web and apps.
- Web: pulling down past the top of the list or a chat no longer reloads
  the page (Chrome on Android), which lost your place and what you were
  writing. A host's name stays under the search while its sessions
  scroll by. In Cockpit, and the other looks that drew them grey, pi's
  answer buttons are tinted with the accent instead of looking disabled.
- Apps: the list's count pills and New agent grow with larger text
  instead of cutting their words off.
- An ended session no longer leaves you stuck: where the box to write in
  was, it says where it ran and offers New agent here, a new pi in its
  folder in which Resume picks up the conversation (or, with no pi there
  that can open one, how to start pi again). A question only pi's
  terminal can answer says that the box comes back once it is answered,
  and that Stop leaves the dialog open there. Web: the sign-in page says
  how to get a passkey, with `pirc-web pair`.
- A tool's output, Thinking or a summary stays open or closed as you left
  it: on the web it no longer closes when the tool finishes, and in the
  apps no longer when you scroll away and back. A run of tools that folds
  into one line comes open if you had opened one of them.
- Web: opening the page, or a chat by its link, no longer shows "No pi
  sessions are running" or "Session ended" for a moment before the
  sessions come; grey rows stand in for them until they do, and the
  "Connecting to the server…" line shows only if that takes a while.
- Screen readers: VoiceOver and TalkBack (and a screen reader on the
  web) now say pi's reply when a turn ends, when it fails or asks
  something, an extension's warning or error, and a message that was not
  sent, without moving your place. In the apps, a tool, Thinking and a
  run of tools are buttons that say whether they are open. On the web, a
  sheet, the model picker, or an image or table full screen keeps the
  focus while it is open.
- Secondary and faint text is darker (lighter in dark mode) where it was
  hard to read, now at least 4.5:1 against its background in every look
  of the web app and in the apps; file chips in your own messages are
  readable on the blue.
- New agent: tapping a folder in the list now only chooses it; name the
  window if you like, then press Start agent. Before, a tap started the
  agent at once.
- While pi works, the message box has one Send, which steers as before;
  hold it (or right-click it) to queue the message instead. The
  Steer/Queue switch is gone. An empty Send now looks switched off in
  every look.
- Beside the list, on a computer or a tablet, the chat's title and its
  lines are in line with the messages under them.
- On a phone on its side, the chat's header is one line and the
  message box grows less, leaving the chat room above the keyboard; in
  the apps nothing sits under the notch any more.
- With a keyboard on an iPad or an Android tablet, Return sends a
  message (Shift-Return makes a new line, Option- or Alt-Return queues
  it), Esc stops pi, n opens the next session waiting, / searches and
  ⌘, opens Settings, as in the web app. Settings lists them.
- Tablets get the list beside the chat when upright too (from 700
  wide: an iPad mini, most Android tablets); the list's column can be
  hidden with a button at the start of the chat's header and made wider
  or narrower by dragging its edge, in the web app and the apps. Sheets
  on a tablet are no longer as wide as the screen.
- The Android app has Android's own controls instead of the iPhone's:
  predictive back (the back gesture shows the screen underneath), a back
  arrow, Material dialogs, ripples, spinners, switches, search fields,
  text selection and scrolling. Nothing changes on the iPhone or iPad.
- The web app no longer stays on its logo for good when the server is out
  of reach as it opens (no network, a deploy): it says so, and tries again
  every few seconds and as soon as it is shown again.
- In the web app, closing an image opened full screen from a message no
  longer offers going back or forking from that message; with Enter, the
  image stayed open and the offer came over it.
- The web app has Sign out, in Settings → This browser: it ends the
  browser's sign-in and turns off its notifications, for a computer that is
  not your own. The passkey stays.
- A question's Dismiss is now "Dismiss and stop", in the web app and the
  phone apps, since it has always stopped pi's turn too; on the web it is a
  full-size target.
- In the web app on a computer, a question that arrives while you type takes
  the focus, so the keys you press next are not the list's (j, k, n), and a
  screen reader reads it.
- In the web app, scrolling up a little while a reply streams keeps your
  place; before, anything short of 80 pixels was pulled back to the end.
- The phone apps say when the connection to the relay is down on every
  screen, in a line across the top as the web app has: before, only the
  session list said so, in small grey type, and a chat left open still
  looked live.
- In the phone apps with larger text, Stop is never pushed off the screen:
  the switch and Stop move to a line of their own when the status leaves
  them no room, and the message box's buttons and the chat's header stop
  growing before they crowd out the message. A host's or group's counts fit
  their line with a long name or large text.
- On a small phone with the keyboard up, a question's options and its note
  scroll within the space left, rather than running off the screen.
- The counts at the top of the session list narrow it, in the web app and
  the phone apps: tap "asking", "done" or "working" to see only those
  sessions, unfolded under their hosts and groups, and tap it again or
  "in all" to see every one.
- The phone apps notice a connection gone silent (a phone out of signal)
  within 10 to 20 seconds, where it took up to 50.
- A message that could not be sent says which it was, "not connected to the
  relay" or "too large to send", in the web app and the phone apps; it said
  "one or the other".
- Small controls are a whole 44 points to tap, drawn as before, in the web
  app and the phone apps: Steer and Queue, Stop, Send, adding and removing
  an image, Copy, Thinking, a table's Full screen, going to the end, and
  Retry, Edit and Dismiss on a message not sent.
- A reply streaming in costs much less, in the web app and the phone apps:
  the session list is no longer drawn again with each word, nor the chat's
  finished replies, and the reply being written parses only its last block
  again rather than all of it. On a long reply the web page's main thread
  went from about half its time busy to a sixth, measured at a phone's
  speed.
- On phones and tablets, the web app's text fields are at least 16 pixels in
  every look, so iOS no longer zooms the page in when one is tapped.

## 0.3.13 (2026-11-21)

- New agent works when pi runs in herdr. It failed every time with
  "write EPIPE": herdr answers one request per connection, and the
  extension asked its second on the first. The session list now also
  shows herdr's workspace and tab names, which it never did.
- The web app's default look is Native, the phone apps' own, first in
  Settings → Look; a browser that chose another look keeps it.

## 0.3.12 (2026-11-18)

- A phone can leave a relay: the relay now takes a client's own key off
  its list when that client asks to leave. The iOS and Android apps use
  it from 1.0.2, in Settings → Relay → Leave this relay, along with
  Settings → Relay → Change address, so a phone follows a relay that
  moves to another port or name without joining again. Before, the only way
  out was reinstalling the app.
- `pirc-web enrol <relay-url>` without a token points the web app at its
  relay's new address; restart it after. The guide's "Moving the relay
  to a new address" says what to do for each part.

## 0.3.11 (2026-11-17)

- The web app keeps following a session whose computer reconnects to the
  relay within a few seconds, as when the relay restarts; before, its
  chat stopped updating, though messages still reached pi. The iOS and
  Android apps get the same fix in their next store build.
- What an extension tells you in pi's terminal (its notifications, such
  as pi-automode's "Auto mode blocked bash: …") now shows in the chat
  too, where it happened: info quietly, warnings and errors in their
  colour. The iOS and Android apps show them from their next store
  build. Needs this release's extension.

## 0.3.10 (2026-11-17)

- Dismiss on a question asked before pi started on your message (some
  extensions ask then) also stops that message from running; before, the
  question closed and the message ran anyway.

## 0.3.9 (2026-11-17)

- The web app opens a long session quickly: it loads the latest 100
  messages and tool calls, and earlier ones as you scroll up, keeping your
  place. What it loads is sent compressed.
- Answering pi's questions, such as pi-automode's permission asks, in
  the web app: the question takes the message box's place while it
  waits, its text laid out as written, with code as code. Yes, No and a
  list's options can carry a note for pi, which the model reads together
  with what follows from your answer. Dismiss now closes the question and
  stops pi, where before it was a second No; it works even when the
  extension that asked gave pi no way to stop it. The command a question
  holds up says "Waiting for you", and a session that asks is marked "?"
  in the accent colour. The list counts each session once, so its counts
  add up. Needs this release's extension. With pi 1.0.0, a turn stopped
  by Dismiss shows as a failed model call ("This operation was
  aborted"); from pi 1.5 it shows as stopped.
- In the iOS and Android apps, from their next store build, a question pi
  asks takes the message box's place until it is answered: its text laid
  out as written, a note for pi that goes with your answer, full-width No
  and Yes, and Dismiss, which closes it and stops pi. The tool call it is
  about says "Waiting for you". A question is shown in blue with "?", not
  as an error, and the session list counts each session once.

## 0.3.8 (2026-11-15)

- The extension is on npm, as `pirc-extension`, and in pi's package
  gallery: `pi install npm:pirc-extension@X.Y.Z` installs it with `npm`
  alone, no `git` needed. It is published from the release's own archive;
  `SECURITY.md` says how to check it. From git before, run
  `pi remove git:github.com/pirc-dev/pirc-extension` first: installed both
  ways, the copy pi loads second now does nothing but say which install
  to remove, where until now both loaded and pi lost the `/pirc` command.
- The web app's session header has two lines under the title: where the
  session runs and the last part of its folder, then its model, provider
  and thinking level, with the context used and the cost at the right. The
  full folder is in the session's menu.
- The iOS and Android apps' session header has the same two lines, from
  their next store build.

## 0.3.7 (2026-11-15)

- The extension is tested with pi 1.0.0 and the current pi on every
  change, and expects pi 1.0.0 or later in 1.x; outside that,
  `/pirc status` says so.
- The guide and the extension's README say what installing the extension
  without a tag means: the next thing published runs on your machine at
  `pi update`, unread. Pin it to a release.
- The extension's repository on GitHub gets releases only: its default
  branch no longer moves with each change, so an install without a tag
  runs the latest release, not the latest build.
- Release tags are signed, from this release on, by a key listed in
  `allowed_signers`; `SECURITY.md` says how to check one with
  `git verify-tag`.

## 0.3.6 (2026-11-14)

- Fixed: in the Docker Compose setup, the relay or the web app could take
  Caddy's fixed address, 172.30.88.2, if it started first, and Caddy then
  failed with "Address already in use". Docker now hands out addresses
  from the upper half of the subnet only; take this release's
  `docker/compose.yaml`.
- The self-hosting guide has a Tailscale quickstart: the relay and the
  web app behind `tailscale serve`, reached from the tailnet only, with
  its certificate.

## 0.3.5 (2026-11-14)

- Container images of the relay and the web app,
  `ghcr.io/pirc-dev/pirc-relay` and `ghcr.io/pirc-dev/pirc-web`, for
  amd64 and arm64, built from this release's own downloads, with
  provenance; and a Docker Compose setup behind Caddy, which gets the
  certificate (`docker/`, and "With Docker Compose" in the guide).
- Fixed: behind a proxy that terminates TLS, the web app counted every
  browser's sign-in attempts as the proxy's, so one client could lock
  everyone out for a minute. Set `PIRC_WEB_TRUSTED_PROXIES` to the
  proxy's address; the Compose setup does.
- The extension is tested with pi 1.5.2 as well as 1.0.0.
- `SECURITY.md` says what PiRC trusts by design.
- An iOS app built from source under another bundle ID no longer asks
  for notifications, which only the publisher's app can receive.

## 0.3.4 (2026-11-14)

- Fixed, in the web app's server: Hono 4.13.18 and @hono/node-server
  2.1.8, for GitHub's advisories on them that reach it: a backslash in a
  request path read as a separator when serving the page, an unhandled
  connection reset that could stop the server, and some routes skipping
  middleware.
- The iOS app's team, bundle ID and App Group are set in one file, for
  building it under your own Apple account (`app/README.md`, "Building it
  yourself, on iOS").

## 0.3.3 (2026-11-13)

- The session list shows each session's cost and how much of its context
  is used, in the web app and the apps. Hosts send them from this
  release's extension on; with an older one, the list shows none.
- A message sent while pi works steers by default, as Enter does in pi:
  pi reads it after the step it is on, and only Stop interrupts.
  Alt+Enter queues it for when the whole task is done.
- The repositories are public.

## 0.3.2 (2026-11-12)

- The macOS relays are signed with PiRC's Developer ID and notarised by
  Apple: macOS asks once, then opens them.
- Fixed: a host given a wrong token in `/pirc enrol` asked to be approved,
  instead of saying the token was refused.
- An app built from source has no paywall.

## 0.3.1 (2026-11-12)

- Notifications show replies and questions as plain text, without
  Markdown's marks.
- `pirc-web enrol` says at once, with the reason, when the relay cannot
  be reached, its certificate is not trusted, or the token is wrong.
- The relay makes its registry when it starts, loads its certificate and
  takes its address before saying it listens; the other commands refuse
  a data directory without a registry, naming it.
- The guide, in the order it is followed, after a walk through it on a
  clean machine.

## 0.3.0 (2026-11-11)

- The first public release: the relay for Linux and macOS, the web app
  and the pi extension, with `SHA256SUMS`.
