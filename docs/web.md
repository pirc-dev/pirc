# PiRC's web app

PiRC's web client, for a phone or a laptop (design section 12, step 12).
This document is its specification: what it does and why. Installing it is
in `docs/self-hosting.md`.

## 1. Shape

Two parts in `web/`, released with the relay (`pirc-web-X.Y.Z.tar.gz`) or
built from any commit with `sh/build.sh web`, and deployed on their own:

- **The server**, a backend for the browser (BFF): a Node service that holds
  one connection to the relay as an ordinary client, with its own key. It
  serves the page, signs browsers in, keeps the live state of every host
  and session, and passes commands on.
- **The page**: the browser app, built into static files the server serves.
  It talks only to the server, never to the relay.

Reasons: an always-running server can send notifications while no browser is
open (section 6), one subscription serves every tab, the browser holds no
relay key and no protocol code, and the relay stays free of browser
concerns (origins, static files).

**For self-hosting only.** The server reads every payload in plaintext, as
a self-hosted relay can (design section 5.1). With end-to-end
encryption, which arrives with the hosted relay, the server would be an end
and see everything, so a hosted relay gets a client designed for that
instead.

**Licence**: AGPL-3.0 (`web/LICENSE`), the copyright Justino Ltd's.

## 2. Access

Whoever is signed in has full access: every host and session, which in
practice is a shell on every host (design section 6). One relay is one
account, so there are no users or permissions; they come with the hosted
relay. The server manages the relay's devices through its own relay
connection: approving or rejecting hosts that ask to join, listing hosts
and clients, renaming and removing them, and issuing tokens for new ones
(design section 5.3). A
token passes through the server to the page and is kept by neither; the
server's log names only its role and label. It will not remove its own
key, which every browser shares.

**Signing in is a passkey**, asked for again after 30 minutes idle. The
sign-in page says how to get one: `pirc-web pair` on the server's
machine, and its link opened in the browser.

- **Adding a passkey**: on the server's machine, `pirc-web pair` prints a
  one-time link, valid for 10 minutes, with its token after `#` so that no
  server log holds it. Opening it creates a passkey on that device (Face ID,
  Touch ID, a fingerprint or the device's PIN) and the server stores its
  public key. A passkey that syncs (iCloud Keychain, Google Password
  Manager) works on the person's other devices with no new link.
- **Each sign-in**: the browser signs the server's challenge with the
  passkey; the server checks it and sets a session cookie.
- **The session cookie** is a random 256-bit secret, `__Host-` prefixed,
  `HttpOnly`, `Secure`, `SameSite=Strict`; the server keeps only its hash.
  It ends 30 minutes after the person last did something: a command, or
  using the page, which says so at most once a minute. The page loading a
  snapshot or following the event stream by itself does not count, so a
  page left open asks for the passkey again. Sessions are kept in memory:
  restarting the server (after a certificate renewal, say) signs everyone
  out.
- **Every request** must name the app's host (else 421) and must not come
  from another site (`Sec-Fetch-Site`, else 403), except opening the page
  itself (a `GET` outside `/api` that the browser marks as navigating to a
  document): a link elsewhere, a bookmark page or a notification must be
  able to open the app, and the page does nothing until it asks the API,
  which is same-origin. A `POST` must carry the
  app's own `Origin` (else 403), which browsers send. Everything under
  `/api` but signing in needs a live session (else 401). Without one the
  server serves only the page, which shows the sign-in. These checks stop a
  website open in the same browser, or a name made to point at the server
  (DNS rebinding), from driving sessions through it.
- **The event stream** checks the sign-in before every batch of events and
  at its 15-second heartbeat, so a lapsed or revoked sign-in stops it at
  once, however busy the session.
- **Signing out**: Settings → This browser → Sign out ends this
  browser's session (`/api/logout`) and turns off its notifications,
  which would otherwise outlive the sign-in (section 6): what a computer
  that is not one's own needs. The passkey stays, to sign in again.
- `pirc-web list` shows the passkeys and `pirc-web revoke` deletes one,
  ending its sessions. Removing the server's key on the relay cuts off
  every browser at once.
- **Limits**: request bodies of 64 KiB while signing in and 1 MiB after,
  but for a prompt, which may carry its images and files (about 25 MiB); 20
  pairing or sign-in attempts a minute per address, behind a proxy the
  client's as the proxy gives it, from a proxy listed in
  `PIRC_WEB_TRUSTED_PROXIES` only (`server/proxy.ts`); HSTS on HTTPS.

Passkeys are tied to the app's host name, so it should be a name that can
follow the server if it moves: moving to another name means making every
passkey again.

Reasons: a passkey needs nothing remembered, cannot be phished or guessed,
and the server keeps only public keys of them. The server's data directory
does hold its own relay key (`client.key`), which is the account's access:
back it up as a secret. Rejected: a
password (phishable, weaker), a link alone with no passkey (whoever holds
the device is in), the network as the only gate (every machine on it is
in), client certificates (fiddly to install on iOS) and a separate sign-on
service (a whole service for one person).

**HTTPS is required** for passkeys, installing the app and notifications;
serving it only on a private network is recommended. A self-signed or
private-CA certificate must be trusted by every device, so a certificate
from a public CA for a name on the private network is the easier route.

## 3. Browser and server

Modelled on comparable apps (chat front ends, agent and coding-agent
remote UIs, terminal and notebook UIs):

- **Commands** are HTTP requests: `POST` for a prompt, stop and the
  actions; each answers `{ok, result}` or `{ok, code, message}`, with
  `id`, the event stream's position when the answer came. For a change
  (model, thinking level, rename) the session broadcasts its new state
  before answering, so the position is past the effect; a prompt is
  answered as it is taken, before its messages arrive. The commands, their
  bodies and their results are listed once, in `web/core/api.ts`, which
  the server's routes and the page's calls are both built from; a reply of
  another kind than the command's is answered `PI_FAILED`.
- **A request ID from the page**: the page makes one for each
  message it sends (a UUID) and sends it again with a Retry, and the
  server passes it on as the request's ID, making one itself only when
  the page gives none. A retry of a prompt pi already has is then not run
  again (design.md, section 7), and a retry still in flight waits for the
  same answer. pi's copy of the message carries the ID, so the page
  matches it to what it sent by ID, and by text only for a copy without
  one (a prompt template pi expanded).
- **Updates** are one Server-Sent Events stream per page: every event has
  a sequence ID, and a heartbeat comment goes every 15 seconds.
- **Catching up**: after a drop the browser reconnects with
  `Last-Event-ID`, and the server replays from a buffer of recent events;
  past the buffer, the page reloads the current state with a snapshot
  request. The page reopens the stream when it becomes visible again
  (`visibilitychange`, `pageshow`), since mobile browsers drop connections
  in the background, sometimes without telling the page.
- **Starting**: the page first asks whether it is signed in. While the
  server is out of reach (no network, a deploy), the splash says so and
  asks again every 3 seconds, and at once when the page is shown again.
- **Ordering**: the page applies a command's result once the stream has
  reached its `id`.
- What the server sends is shaped for the screen ("session X is working",
  "append this text to message M"), not raw PiRC frames.
- Messages are defined once, in TypeScript shared by the server and the
  page.
- Served over HTTP/2: browsers allow only 6 streams per name over HTTP/1.1.
  A proxy in front must not buffer the stream. The stream is written
  directly, not with Hono's own helper, which sets a header HTTP/2 forbids
  and so brings the server down; the end-to-end test runs over TLS and
  HTTP/2 for that reason.
- **Bounds**: the server keeps the last 5000 events, or 16 MiB, for pages
  catching up; a page that stops reading (a phone gone off the network
  without closing) has its stream ended after 2000 unread events, and
  catches up when back. A chat keeps its latest 1000 items on the server.
  A compaction's command waits at most 15 minutes.
- **A chat's latest items first**: a page is sent a chat's
  latest 100 items, in its snapshot and in a reset on the stream, and asks
  for those before them, 100 at a time (`/api/chat/<id>/older`), as its
  reader nears the top; what was on screen stays where it was. A long
  chat's 1000 items can be 1.3 MB of JSON, and seconds of drawing on a
  phone. A change to an item the page has not loaded is marked `old`, and
  the page leaves it for when it loads that item; an answer made before
  such a change is asked for again, and one that comes after the chat was
  reset is dropped. A reset whose items follow on from those the page has
  loaded keeps them, so a reader scrolled up keeps their place. A failed
  load says why, with a button to try again. The snapshot and older items
  are compressed (gzip or brotli, as the browser takes); the event stream
  is not, which would hold events back.
- **New versions**: a page left open keeps running the version it
  loaded, and nothing else reloads a page already open, so a deploy would
  reach nobody who kept the app open. So the page asks for its own HTML (`/`, never cached) when shown again, when its stream opens, and
  every 15 minutes on screen, at most once a minute; when the built files
  it names differ from its own, it reloads. It waits while anything would
  be lost: a draft, a message not yet settled (a refused one until it is
  dismissed), a chat scrolled up, a search, an open sheet or model picker,
  a sign-in under way; it looks again every 5 seconds. It reloads at most once for
  a given version, so a page still served the old one does not loop.

Reasons: on a phone that sleeps, a command sent as a request fails at once
and can be retried, where one sent into a half-dead WebSocket waits for a
timeout; and the stream needs no library and every command can be tried
with `curl`. Opencode's server, the nearest comparable, has the same split.
Rejected: one WebSocket with JSON (keeps a command and its updates in one
order, but needs reply matching, heartbeats and a send queue of its own),
WebSocket with protobuf (no gain for one person's small messages, and
unreadable in a browser's tools). A WebSocket would be right for fast
traffic both ways, such as a terminal in the browser.

## 4. Client logic

The code that keeps the host and session list current, loads a session's
history and merges live events into it (asking again after a gap), and
matches replies to requests lives in its own folder, `web/core`, with no
code that only Node can run. So do the rules every client's screens
follow: the list's order and the next session waiting (`order.ts`), a
sent message shown until pi's copy of it appears (`pending.ts`), and how
the chat groups tool calls (`chat.ts`), and what a session is called
and where it runs (`names.ts`, dates written in the client's language),
and which notices to show and what their notifications say
(`notices.ts`, from the notice the host puts in each announcement);
the page keeps only what touches
React or the browser. All of it is tested by shared cases kept as data
in `cases/` at the repository's root: recorded exchanges (relay frames in,
the expected state of sessions and history out) and its pure functions'
results. `cases/README.md` describes them.

Reason: the mobile app talks to the relay itself (design section 12, step
13). It is Flutter, so its Dart version is written
to pass the same cases, and they behave the same. They are at the root,
not in `web/`, since they belong to neither client.

## 5. Stack

- **Server**: Hono on Node 22 or later, bundled with esbuild into one
  file, as the extension is; `relay-client` for the relay.
- **Page**: React, TypeScript, Vite and Tailwind, with our own components,
  using Radix's unstyled parts only where accessibility is hard to get right
  (menus, dialogs).
- **One look**: grouped cards on tinted greys in the system's own font
  (San Francisco on Apple's, Roboto on Android), so the page downloads
  none. `look.ts` sets `data-scheme` on the root element before the
  first render, from Settings › Light or dark: the system's setting,
  followed as it changes, unless Light or Dark is chosen, kept in this
  browser. `index.css` holds the palette, light and dark, under one set
  of names given to Tailwind as colours and fonts. The first pages
  (signing in, adding a browser, the hosted client's join) are one
  centred column under the app's icon, PiRC's one mark; on a computer
  the action sits under the title, on a phone low enough for a thumb
  (page/src/screen.tsx). Rejected: several looks to choose from in
  Settings. Each change to the page had to be dressed and looked at in
  every one, and the one tried as the redesign served on its own.
- **What it looks like**: one palette of tinted greys, one accent, four text sizes (17, 15,
  13, 11) and the work in one mono font; colour for status only where pi
  needs the person (an orange for asking) and as small marks. The chat:
  the person's messages
  in a grey bubble on the right with Copy under it, tool
  calls as one mono line with a small state dot (an edit's "+6 −2" on
  it). Open, an edit is a diff: both line numbers (one in a narrow
  column), unchanged lines between hunks folded to a count, the changed
  part of a line changed in place marked, Copy. A command shows "exit N
  · took" on its line and opens to its last 8 lines (Show all), the
  command first; a failure opens by itself and its exit is in the red.
  Green and red, for diffs and results, are quieter than the status
  colours. "N files changed" opens Changes: every file pi edited or wrote
  in the loaded chat, its lines added and removed, and each edit as a
  diff with Show the call. Changes and a run of tool calls opened out of
  the chat share one panel, beside the chat on a computer and over it on
  a phone, and one step back: one shows at a time, the call reached from
  a file goes back to it, and its close, Escape or Back closes the panel.
  Reason: a panel each crowds the chat with four columns, and swapping
  one for the other as two steps in the history can leave both open,
  neither closing. A widget that is a list of tasks (a to-do list, background
  agents) is a checklist above the box: its name, "2 of 4" and a bar, the
  task under way heavier, those done struck through. On a phone, round
  Back and actions either side of the title in a pill, what pi is doing
  under it ("◐ Working · 2m", "● Asking you", "Done · 9:52") and the
  changed files; the working line above the box goes. The box is a pill
  of two rows: the text, then +, the model in one button with its
  provider and the thinking level under its name (a sheet: the thinking
  level, the last three models used with this agent that the session
  offers, All models) and Send, or Stop while pi works. Beside the list,
  the header is one line (the list's button, the title, the host, the
  changed files, actions) and the box a bordered one with Attach, the
  model and its provider and the thinking level under the text, then
  Send, or Stop while pi works. The model opens the model picker, searched,
  on every session, the agent's own settings (the session model) as much
  as pi's older list: a menu of every model a provider offers would run
  past the screen. Every list of models names each one's
  provider: under its name, or as the heading of its group. Context and cost show in the header only if turned on in
  Settings (off by default); they are always in the session's actions.
  pi's tool calls in a row are one grey pill, a wrench and "Called 3
  tools" ("Calling" while one runs, failures counted, "Waiting for you"
  on the call pi's question holds up), which opens to each call, itself
  a fold; pi's thinking is the same pill, a lightbulb and
  "Thinking".
  Under each of the person's messages, Copy, its time and two ticks (in
  the conversation pi works from); one still on its way has a clock, then
  one tick once pi has it, with what it waits for on a line of its own. Questions and approvals: one floating
  card, answers on grey, the picked one darker. The list: flat, no title, count pills or cards;
  hosts and groups as plain headings that fold (folded, "· 3 hidden"),
  one line a session (a mark: the orange dot of a question, ◐ working, ✓
  new, nothing idle; its name and the time; its folder only on
  pointing at it), and a
  question adds what pi asks. No line at the top: the Activity button's
  orange dot says something asks. On a phone, as Rex's list: the
  hosts by name, each name large; straight under it, with no
  heading, its sessions in no folder (no tmux session or herdr
  workspace) on a card of their own, then each folder: its name small and grey
  with + and a chevron, its sessions on one rounded card, each with pi's
  mark on a tile (a dot on its corner: orange, it asks; green, something
  new), its name and the time or three pulsing dots while pi works, and
  under them what pi asks or the latest message. Folded, a host or folder
  is its name and that dot alone (a host adds its count); a folder whose
  sessions have all been quiet for a week starts folded, and a fold
  chosen is kept. Search lists every session flat, the most recent
  first, each saying its host and folder; what matched is underlined in
  green. Floating buttons at the foot: Settings, Search and Filter, New
  agent; the filter's menu also adds a host and shows one host's. Beside the chat, as
  desktop apps do: a search field ("/") and a small New at the top, the
  filter as a menu, denser rows that show the pointer, the + on a heading
  on hover, Settings in a footer (the shortcuts are listed in Settings).
  Colour, as the apps: the logo's green (light #196b49, dark #56d7a1)
  fills only the one main action on a screen (New agent, Send, an
  answer, Start agent, a sheet's button); what was the accent elsewhere
  (links, which are underlined, text buttons, icons, what is selected,
  the person's bubble) is ink or grey, and a finished tool's dot grey,
  so that green never says "it worked". Paths stay out of sight: the
  list and the header name the host, the folder only on pointing at it.
  Reason: rich where the content has meaning, quiet everywhere else.
- **The session's actions are a sheet** from the bottom: model, thinking
  level as one row of seven ("min" and "med" shortened, so that it fits a
  phone), cost and context (what it has cost and how full the context is,
  shown in the row as the sheet opens; the row gives the details),
  compact, rename and new session, the last two asked in the sheet itself
  rather than in the browser's dialogs. Sheets, the model picker and a
  table full screen are each a step in the history, so going back closes
  the top one.
- **Context and cost in the chat's header** (`42% context · $0.31`),
  at the end of the title's line, which gives way to it. The page asks pi
  for them when the chat opens, after each reply and when the model
  changes. Tapped, they open a sheet that says what they are: how many of
  the model's tokens of context the conversation fills, with the meter the
  list shows, that pi compacts it when nearly full, and that the cost is
  pi's count at the provider's prices (page/src/Usage.tsx, usage.dart in
  the apps). Reason: how full the context is decides when to compact or
  start afresh, and would otherwise be three taps away; a bare "42%" and
  a hover title explained nothing on a touch screen. The sheet's row
  still gives the details.
- **Cost and context in the session list**: each row has what the session has cost (`$1.84`, its whole
  total, as pi's footer) and a small meter of its context, grey, in the
  working colour above 70% and the blocked colour above 90%, as in pi,
  before the time; the figures in its title. They come in the session's
  announcement (session.proto, from extension 0.3.3), which the extension
  sends again after each of pi's messages; a row from an older extension has
  neither. Reason: which sessions are filling up or dear is a reason to
  open one, and would otherwise show only inside it.
- **Text contrast**: the secondary and tertiary text (`--ink2`,
  `--ink3`) is at least 4.5:1 (WCAG AA) on its paper, cards, sheets and
  the grey wash over each, light and dark, with a step kept between the
  two, and red text on its pale red likewise; web/test/contrast.test.ts
  holds the colours to it, and the app's test/contrast_test.dart its own.
  File chips in a message's bubble take the bubble's text colour,
  outlined, rather than grey on the bubble. Reason: iOS's own tertiary
  label is about 3:1; the step down stays, at a darker shade.
- **High contrast** (Windows' forced colours): the system paints every
  background in its own colour and drops shadows, so a shape drawn by a
  fill or a ring (Tailwind's rings are shadows) would vanish. Those
  elements carry the `edge` class, which outlines them there and nowhere
  else: buttons, the switch, the segments, the user's bubbles, menus and
  notices. A chosen segment and a switch that is on take the system's
  highlight colour, and the switch's knob its button text colour
  (`index.css`, at the end).
- **Screen readers**: what changes in an open chat is said without the
  reader's place moving (page/src/said.ts, the app's core/said.dart):
  pi's reply when a turn ends, that it failed or what it asks (by the
  session's notice, as a notification would say it), an extension's
  warning or error, a message not sent, and what an action answered
  under the header; nothing the chat showed when it opened. On the web,
  through two regions kept in the page from the start (announce.ts), one
  polite and one that interrupts for errors; in the apps, an
  announcement on iOS and a live region on Android, where announcements
  are deprecated and VoiceOver would move to a live region. Something
  over the page (a sheet, the model picker, an image or table full
  screen) makes the rest inert while it is open, as a native modal
  dialog does (modal.ts), and gives the focus back after. Folds are
  `<details>`, which say whether they are open; the apps' tool rows,
  Thinking and runs of tools are buttons that say so too. Each message
  is said with who wrote it: "You" before the user's, "pi" before a
  reply (on the web a visually hidden word, in the apps the bubble's or
  reply's label), as nothing but its place on the screen says it. In
  the list, a session's row is said title first, then its status and
  how long ago in words ("4 minutes ago"), then its window or where it
  runs, a mute, its cost and context (page/src/listsaid.ts, the same in
  the apps); a host's or group's fold shows its counts with their words
  and the total as "2 sessions", and says its name and counts ("ci, 1 working, 2 sessions"),
  whether it is open its expanded state. The list's own counts above keep
  their words.
  Reason: symbols alone say nothing to someone new, and the top counts
  are where a reader learns what the group rows' symbols mean.
- The page's title, in the browser's tab, window and history, says what
  is open, a chat's title, a host's or group's list, "Sessions" or
  "Settings", then PiRC; before it, in brackets, how many sessions are
  asking or have news, as the list counts them, so that a tab in the
  background shows pi is asking: "(2) docs · PiRC" (page/src/title.ts).
- **The composer, while pi works**: Stop turn on a line of its
  own, by "Working · 27m 22s" ("Working · 27m" on a phone's width, the
  word kept, the seconds let go), and away from the send button; and
  Send, the same button as when pi is idle, which steers. Held on a touch
  screen, right-clicked, or opened with the menu key, Send offers "Send
  now" (pi reads it after the step it is on) or "Queue" (pi reads it when
  the whole task is done); the box's hint says "Message pi now", and once
  something is written, the line with Stop says how to queue it instead,
  in the reader's way: "Hold Send to queue" on a touch screen and in the
  apps, "Right-click Send or ⌥↩ (Alt+Enter) to queue" with a mouse. It
  said "Steer, or hold to queue" before, which was wrong with a mouse
  (holding it does nothing), read as holding the box on a phone, and
  used a word of pi's that a newcomer does not know.
  Enter and Cmd/Ctrl+Enter steer, Alt+Enter queues, as in pi. The apps
  are the same, a long press (or a secondary click) opening a sheet with
  the two. Reasons: neither Steer nor Queue cuts into pi's work, only
  Stop does, and Steer, what Enter does in pi's own terminal, is what is
  usually meant, so it is what Send does; a Steer/Queue switch beside a
  button that said which and Stop was three controls for one message,
  and a choice to set before each send. Queueing behind a hold is how
  messaging apps keep other ways to send (Telegram's, iMessage's), and
  the message shows as "Queued" or "Steering" in the chat once sent, so
  what was chosen is never hidden. Stop stays its own button, not Send
  turned into Stop as in chat apps where one cannot write while a reply
  comes: here one can, and Stop would vanish while writing. Stop next to
  Send would be one slip from the wrong one. An empty Send is grey, as
  a disabled button.
- **Enter sends, Shift+Enter makes a new line**, except while the
  screen's own keyboard is up, whose return key is the only way to a new
  line there, and the button sends. Cmd/Ctrl+Enter sends everywhere. As
  browsers cannot say whether there is a hardware keyboard, the screen's
  keyboard is told by what it hides (`src/viewport.ts`, screenKeyboard):
  what shows is 100 or more shorter than the tallest it has been at that
  width, measured by the visual viewport (iOS shrinks it for its
  keyboard) or the page (Android, with resizes-content). A hardware
  keyboard leaves at most an iPad's bar of shortcuts, less than that, so
  an iPad or phone with one sends with Enter, as the apps do (their own
  test is the keyboard's inset, keys.dart); with a mouse or trackpad
  (the primary pointer is fine), Enter always sends.
- **The page fits above a phone's keyboard** (`src/viewport.ts`): while a
  field has the keyboard, the screen takes the height and place of what
  the phone shows above it, so the header stays at the top and the
  message box sits on the keyboard; once it goes, the whole screen again,
  scrolled back to the top, as also on coming back to the app. Reason: an
  iPhone keeps a web page as tall as the screen under its keyboard and
  slides all of it up to show the field, the header going under the
  status bar and a gap opening above the keyboard; and its home screen
  apps can leave the page short and offset after the keyboard goes, a
  black band where it was, which only a reset ends.
- **Tool calls one after another read as one log**, and two or more in a
  row that finished well fold into one line ("✓ 3 tools grep, read,
  edit") that opens to them; one running is open, showing its output so
  far, and one that failed stays in sight. A fold the reader opened or
  closed stays so while the chat is open (Tool.tsx's Opened, the app's
  _Opened): through its tool finishing, its run folding into one line
  (which comes open if one of them was opened), and in the app its row
  scrolled away and back. Reason: an agent's turn is mostly tool calls,
  and the reply is what is read.
- **On a tablet or a laptop, the list and the chat side by side** (from
  700 px wide and 500 high: an iPad mini upright, but not a phone on its
  side), the open session marked in the list. The list's column is 380
  wide, as far as the chat keeps 400; dragging its edge (or its arrow
  keys) makes it 280 to 560, and a button at the start of the chat's
  header (Settings', or the empty pane's) hides and shows it, both kept
  in the browser. Reason: an upright tablet had the phone's layout, and
  a laptop's list could not make room. Rejected: 1024, which left
  every iPad but the 13-inch upright with the phone's. Both stay in the page at
  every width, hidden or not, so that turning a tablet or resizing a window keeps the
  chat's draft and pending messages and the list's search. Beside the
  list the chat has no back button, and its actions sit by its title.
- **Headers stay put**: neither the list's header nor the chat's folds
  on scroll. Reason: on a phone the chat's header is already one line.
- **The chat header's path is a path of links**: under the title, the
  host and its tmux session or herdr workspace (`studio › work`) open
  their lists, as Back would on a phone; on a laptop or tablet the list
  beside the chat changes and the chat stays (the list shown if hidden).
  The window and the folder follow after dots, so only links are joined
  by ›. Each link is a finger's target, 44 by 44, over the title's foot and the
  model's line (the line's own box is that tall, as its cut would
  clip a larger target). Reason: a
  path with › reads as places to go to, and the list of a session's
  neighbours is the one a reader wants from a chat.
- **Muting a session**: Mute notifications in a row's menu and in the
  chat's actions, where the session's pi takes it (`set_muted` among its
  requests), sends `SetMuted`; pi keeps it in the session's file and
  announces `notifications_muted`, and no client shows its notices
  (`core/notices.ts`, counted as shown, so that unmuting shows none of
  them), nor does pi ask the relay to wake phones for them. A muted row
  shows a crossed-out bell. Reason: a phone's own settings and the app's
  switch silence every session or none, and iOS cannot drop a push once
  it comes, so a mute has to stop it where it starts.
- **Pinning and hiding a session**: Pin and Hide in a row's menu and in
  the chat's actions, where the session's agent takes them
  (`set_pinned` and `set_hidden` among its requests), send `SetPinned`
  and `SetHidden`; the agent's adapter keeps them with the session, as
  mute, and every client shows the same. The list of every session shows
  the pinned ones first under Pinned, each saying where it runs, in the
  places the person gave them: dragged with a mouse, or Move up and Move
  down in a row's menu, which give it a place between its new
  neighbours (core/order.ts, pinPlace). A host's hidden sessions fold
  into "N hidden" at its end, a dot on it for what needs the reader; a
  question does not bring one back, but it counts in "asking", and a
  count tapped lists it with the rest. With a mouse, a row also shows a
  pin button beside its ⋯. The same in the apps, but for dragging.
  Reason: the order is fixed, so the person chooses what comes first and
  what stays out of the way, and the same on every device.
- **Find in chat**: from the chat's actions, or ⌘F (Ctrl+F) with a
  keyboard in place of the browser's, a bar under the header searches the
  loaded messages and replies as rendered, ignoring case and buttons'
  words; every match is highlighted (CSS custom highlights, the page's
  text left as it is) and the one shown more strongly, starting with the
  newest; Earlier and Later (Enter, Shift+Enter) move and wrap, and
  Escape or Done closes it. With earlier messages not loaded, it says so
  and offers to load them (the apps, which cannot load them, say so).
  Tool calls and thinking are not searched.
  Reason: the browser's find cannot be reached in an installed app, and
  does not say where in a long chat a word is.
- **Wide blocks**: the chat's words keep a column of 40rem (640 in the
  apps); code, a tool call and a table that scroll sideways in it grow
  beside it instead, as far as their widest line needs, up to 72rem
  (1152), centred on the column while both sides have room (Wide.tsx,
  wide.dart). Still too wide, a phone's most of all, code and a tool's
  output offer Full screen beside Copy or the output's heading, as a
  table offers it under itself; full screen, the bar names the file or
  the tool. Reason: a reading measure suits words, not a log line or a
  table, and the room beside the column was empty on a big screen.
- **A row's menu**: Mark as read or unread, Rename…, New agent beside
  it… (where its machine can open one), Stop turn (while the agent works)
  and Quit, named for the session's agent ("Quit Claude Code…"; greyed
  while it works, "Quit pi: stop the turn first"), each as in the chat's
  menu, the read mark aside. With a
  mouse, right-click the row or its ⋯, shown while the pointer is over it
  or the focus in it (out of the tab order: the menu key and Shift+F10 on
  the row open it); arrows move in the menu and Escape gives the focus
  back. Held on a touch screen, the same as a sheet; the click that ends
  the hold is swallowed. The apps: held, iOS's context menu (the row
  lifted on a card) or a menu at the finger on Android; right-clicked
  with a pointer, the menu; a screen reader's custom actions; and swipes,
  as a mail app's, right for the read mark (past half the row, done) and
  left for Quit and More, never done by the swipe alone. Reason: every
  action a session has needed its chat opened first, and these are the
  ones done to a session rather than said to it; each is a shortcut, so
  none hides anything.
- **Beside the list, with nothing open**: the sessions waiting for the
  reader, "2 sessions are waiting for you", those asking first, then those
  finished since last opened, each the most recent first, with its status,
  title, what it waits for and its host, each opening its chat (six at
  most, "And 3 more in the list."); with none, "Choose a session to see
  its chat." (page/src/App.tsx's Choose and title.ts; waiting.dart in the
  apps). Nothing opens by itself, which would mark it read. Reason: two
  thirds of a computer's window said only "Choose a session" while one was
  asking.
- **The Tab key on a computer**: the list is a navigation landmark and
  the chat or Settings the main one; the first Tab beside the list shows
  "Skip to the chat" (or Settings), which goes to the message box; and
  the list is one stop of the Tab key, the last row or header focused,
  else the session open, with the arrows inside it: Up and Down between
  sessions and the hosts' and groups' headers, Left and Right between a
  header's open, + and fold, Home and End (page/src/roving.ts). Reason:
  each group's three stops and each session's one put fifty stops before
  the message box, and nothing jumped past them.
- **Stopping, in words**: "Stop turn" wherever the agent's turn is
  stopped (the composer's button, a row's menu, Esc), "Quit" and the
  agent's name where the agent itself is ended ("Quit pi", pi's /quit;
  "Quit Claude Code"), and an item that waits for the turn says so ("Quit
  pi: stop the turn first") rather than only greyed. Every label names the
  session's own agent, never pi for another. Reason: "Stop" meant four
  things, and a greyed item gave no reason.
- **A sideways swipe in a chat, on a phone,** goes to the next session in
  its group, in the list's order, or the one before; the dots under the
  title say where it is among them. Right from the first goes back to the
  list. A swipe that starts in a field, or on what scrolls sideways (a wide
  code block or table), is that thing's own (`swipe.ts`).
- **⌘K, as Rex's** (Ctrl+K elsewhere): one box over the page to go to a
  session or run an action. With nothing typed it lists the sessions
  waiting (asking, then failed, then new), then recent ones; what can be
  done to the open session (model, compact, find, its row's menu); and ways
  to move (next waiting, previous or next in the list with ⌥↑ and ⌥↓, back,
  forward, Activity, a new agent, Settings), each with its key, so that the
  box teaches the keys. Typing narrows it, and finds every session,
  computer, group and setting too; ⌘P opens it with all of that from the
  start. ↑ and ↓ choose, Enter runs, Esc closes. Works wherever the focus
  is, and with the letter keys turned off. Not on a phone, where the search
  finds sessions and a chat's actions are one tap.
- **Every search box matches as fzf does** (`core/fuzzy.ts`, and the app's
  `core/fuzzy.dart`, held to the same answers by
  `cases/functions/fuzzy.json`): ⌘K, the list's search, the model and
  folder pickers and the `/` menu. Each word typed is found by its letters
  in order, case ignored, scored higher at the start of a word and for
  letters together. Ties go to the shorter run between spaces around the
  match, so a session named exactly what is typed comes before those whose
  names start with it, then to the match ending sooner. A match in a
  session's name, or a ⌘K item's label, comes before one found only in the
  rest. Letters far apart still match, last: fzf's choice, kept.
- **Keys on a computer**: j and k
  move through the rows of the list and Enter opens one; n opens the next
  session waiting for the reader (those asking a question, then those
  finished since last open, each in the list's order, round again); Esc
  stops the turn in the open chat, as in pi's terminal. Settings lists
  them, with a switch to turn them off; ? opens Settings, and Esc leaves it, as its Done does beside the list. Only where there is a mouse or
  trackpad (as Enter sending is), never while typing in a field, with a
  modifier held, or while a sheet is open, which Esc closes instead. Esc
  in the message box leaves it, and only a second Esc stops the turn, so that
  Esc pressed from habit while writing does not stop a turn (the reason
  Stop moved away from Steer, above); nor while pi asks a question,
  which has its own answers and takes the focus when the message box it
  replaces had it. A select's numbers, 1 to 9, pick its options, as the
  numbers printed on them say, unless the note is being written (it goes
  with the answer); a confirm has no keys, since n is the next session
  waiting and y alone would be a Yes pressed by mistake. The app takes the
  same numbers from a hardware keyboard. Reasons: a letter alone can be pressed by
  mistake or by voice control, hence the switch; the mock-up's status
  line was not taken, Settings being where the app's other settings are.
- **Search**: on a phone a floating button at the foot of the list, in
  the thumb's reach; beside the chat a field at the top of the list. A result marks what matched in its title and in where
  it runs, underlined in bold, as the model picker does; a match only in its folder, model or latest message marks
  nothing, as those are not shown.
- **Settings is a screen of its own**, at
  `/settings`, opened by a button at the right of the session list's
  title (or ?): on a phone it takes the screen as a chat does; on a
  laptop it is where a chat would be, the list beside it, and the button
  closes it again. Back, or Esc, returns to the chat or list it was
  opened from. First "This browser": notifications (a switch, with a
  line saying why when it cannot be used, and a test), light or dark (one
  segmented control) and, on a computer, the keys (a switch, and the
  keys listed). Then "Hosts" and "Clients" (design section 5.3): every host and
  every client registered with the relay, a dot for online, this app's
  own server first among the clients as "This web app", every browser
  signing in through it, and "Notifications on" for an app the relay
  wakes through the push gateway; one tapped opens a sheet to rename it, its
  whole key shown, and below, to remove it, after a confirmation saying
  what that does (not offered for the app's own server). Under each
  section, "Add a host" or "Add an app": a name, then a one-time token
  shown once, as the `/pirc enrol` line to copy for a host, or as a QR
  code and `pirc://join` link for the app. The word "device" is not
  used. Not connected to the relay, each section says so
  instead of a list that
  could be stale. Reasons: a footer under the last session would be out
  of sight on a long list and unlike the rest of the page; a sheet would
  be enough for a few switches but sits far from the button on a laptop
  and would not hold what is to come, sign-in settings such as how long a
  sign-in lasts. Not taken: a card
  on the list asking a phone to turn notifications on.
- **Fonts are the system's own**, named in `index.css`: the page
  carries none and fetches none, and opening the app tells no one else.
- **The icon** is a terminal prompt sending a signal, set on one colour;
  the master is `web/page/logo.png`, from which `sh/app-icons.sh` makes
  the mobile app's.
- **What hosts send is shown as text**: markdown is rendered without raw
  HTML, under a CSP with no inline script, and its links open in a new
  tab, so that a host's reply cannot take the app somewhere else.
- **Something moves from Send to the end of the reply.** A sent message
  shows at once, faded, until pi's own copy of it replaces it: "Sending…",
  then, sent mid-run, "Queued" or "Steering", and sent while pi compacts,
  "Queued" until it finishes. Refused, it stays with the
  reason, Retry and Edit; still queued when pi goes idle, after a Stop,
  it says pi put it back in its own input box. While pi works and nothing
  streams (waiting for the model, between tool calls), dots at the end
  say so. These live in the page only, so a reload forgets them.
- **The session list names sessions as pi does** (design section 4):
  pi's name for it, else its first message, else its folder, with when it
  last had a message; no preview of that message, which search still
  finds. Each has its window's or tab's name above its own. One that has
  finished since it was last open is marked, as are the host and group
  headings over it. What was read is
  kept in the browser only, and a session first seen there counts as read,
  so that a first visit marks nothing.
- **A host, or a group, has a page of its own** (`/h/<host>`,
  `/h/<host>/<group>`): its line's menu (right-click, or hold it on a
  touch screen) opens it with "Show only", as does Activity's menu
  for a host; a tap anywhere on the line folds it, on its own page too.
  The menu also has a new agent there, where its plus does, and Fold.
  Beside a chat the page opens in the list and the chat stays. A host's page keeps its sessions grouped by tmux
  session or herdr workspace; a group's lists its sessions alone. Each has
  its own counts and searches only what it shows; back goes up a level, and
  a chat goes back to the list it was opened from.
- **Hosts and groups start open.** One folded stays folded, kept in the
  browser (on the phone, in the app), so that a list first seen, as after
  adding a computer, shows its sessions rather than a closed heading.
- **Activity, as Rex's**: one button (◉, at the foot on a phone, under
  the search beside a chat, ⌘. or Ctrl+.) turns the list into what
  needs the reader, across every computer: Asking you, Failed (a turn
  that failed, unread, with its error in red), Working (with what it
  does now, its newest tool call running: "$ npm test", "✎ a.md"), then New
  (finished, unread), most recent first under each, each row with its
  computer and group on a line of its own; the rest are one line at the
  foot, "N quiet sessions · Show". Held, right-clicked or from its
  chevron, its options: group by what needs you or by computer and group
  (the plain list's headings, all unfolded, with only those sessions),
  quiet sessions too, which computer, mark all as read, add a computer.
  Its choices are kept in the browser until changed; an orange dot on
  the button while it is off and something asks. Pinned sessions take
  their places under it. The same in the phone apps, its options a sheet
  from the button held. Reason: the filter it replaced showed one count
  at a time and kept the list's headings, so three sessions asking on
  three computers stayed three screens apart.
- **The list's order is fixed**: hosts by name, the groups in a host by
  their number, and under a host, in a tmux session or herdr workspace,
  or among sessions in neither, by window in the terminal's order, then
  those in no window by when they started, oldest first
  (core/order.ts). A row moves only when its session starts, ends or
  changes window, never with what it does; the same in the apps.
  Searching, before a word, every session is listed flat, the most recent
  first: on a phone from the magnifying glass; beside the chat, from going
  into the search field (a click, or "/"), until Escape, a click away or
  a session picked from it, which closes it. Reason: beside the chat, on a laptop or an iPad, the list stays
  in view, and rows moving under the pointer as turns ended and messages
  went made it hard to use; what needs the reader is marked, and the
  next waiting is a key away, so the order need not show it. Rejected:
  the most recent first, as Claude's apps, which suits a list opened,
  used and left, as on a phone, but not one always in view; a choice of
  order, which would leave the default to decide for nearly everyone.
- **Statuses in herdr's words and symbols**: `◐` working (amber), `✓`
  done, finished since last open (teal), `○` idle (green). The colors are
  darkened in light mode, where herdr's light palette is too faint on
  white. A session asking a question, herdr's blocked, is marked `?` in
  the accent colour, as something waiting for the reader rather than an
  error, before the others.
- **Tables scroll sideways on a narrow screen** rather than squeezing
  their columns until words break. Each column keeps a readable width,
  the first stays in view while the rest scroll under it, and the edge
  that hides more fades the column cut there, over its words, so that it
  reads as going on. Under it, how many columns are out of sight to the
  right ("3 more columns"), which scrolls to the next of them. Reason: a
  shadow under the words was too faint to see, and a right-aligned
  column cut at the edge showed nothing at all. One wider than the
  screen can open full screen, which shows most tables whole with the
  phone turned sideways; going back closes it.
- **Scrolled up, the chat says when there is more.** It follows the end
  only while the reader is there; scrolled up, a button goes back to it,
  and says "New messages" when something came meanwhile.

Reasons: the stack with the most ready-made parts for
chat-style rendering (markdown, code highlighting, long lists). React's cost
with token-by-token streaming is known and handled by keeping finished
messages from re-rendering.

## 6. What it does, and notifications

**At its core:**
- the hosts and their sessions, live, with which are working;
- a session's history, then its live stream: markdown, code, tool calls
  (collapsed) and thinking;
- prompt and stop;
- the actions of design step 8: model, thinking level, compact, new
  session, `/cost`, `/context`;
- the connection's state, and catching up after the phone sleeps;
- the passkey sign-in;
- installable as an app, with a manifest and a service worker.

**Notifications** by web push, when a session finishes its turn. The
server keeps the push keys (VAPID) and the browsers' subscriptions and
sends through the browser vendors' push services, which see only
encrypted content; the server's machine needs to reach them (outbound
HTTPS). On iOS, push works only for an app added to the home screen (iOS
16.4 and later).

- **Which turns**: every turn that ends, wherever its prompt came from
  (the terminal or a client), so that a task started at the desk tells
  the phone it is done. Not a turn stopped on purpose (an abort), nor a
  session that ends while working. Not when a page is showing that chat,
  on any device: a page holds an event stream for the chat it shows, and
  closes its stream while hidden, so an open stream means the chat is on
  a screen. Later, perhaps: quiet while pi's tmux window is on screen with
  recent typing, which needs the extension to say so.
- **What it says**: the session's title and host, and the first 120
  characters of pi's reply, or "Failed:" and the error. It shows on the
  lock screen even when the sign-in has lapsed; the phone's own setting to
  hide previews when locked is the way to keep it off there. One per
  session: a later one replaces the earlier (the notification's tag and
  the push's topic), and a push service keeps one for a phone that is off
  for a day at most. Tapping it opens the chat.
- **In each browser**: turned on in Settings (section 5), which
  asks the browser's permission, subscribes it and sends a test
  notification; turned off there. A subscription belongs to the passkey
  signed in when it was made, so revoking a passkey stops its devices'
  notifications; one a push service says has ended is forgotten. They are
  kept in `push.json` in the data directory, with the server's push key:
  losing it means turning notifications on again on each device.
- **Questions too**: a question pi asks for an extension (design.md,
  section 8) notifies as a finished turn does, its body "Asks:" and the
  question, unless a page shows the chat; one asked before the server
  first saw the session does not.
- **From the host's notice**, shared with the mobile app: which turns and
  questions notify, and the reply's first 120 characters, are worked out
  by the extension, which puts the latest notice in the session's
  announcement; the server, like the app, writes the notification from it
  with code in `web/core`, and alone keeps quiet while one of its pages
  shows the chat (design.md, section 12, step 13). Browsers get web push
  from the server. A new number is news (a session first seen is not; one
  back after its host dropped is not first seen, so a notice raised while
  it was away notifies), its text cut by the host to 120 code points; a
  session from a host whose extension predates notices, which never
  carries one, notifies by the rules above, worked out here from the chat.
- **Written here, not a library**: the encryption (RFC 8291) and the
  push key's token (RFC 8292) are about a hundred lines on Node's crypto,
  tested against the RFC's example.

**Beyond that, each with its own change below the web app:**

- **Fork and clone**: tap one of your messages to fork from there; Clone
  is in the session's actions.
- **Resume and past sessions**: Resume in the session's actions lists
  this folder's saved sessions, with a switch to every folder's.
- **Reload**: Reload in the session's actions.
- **pi's session tree**: tap one of your messages to go back to before
  it, with or without a summary of what came after; Branches in the
  session's actions switches to another branch.
- **Approving hosts in the app**: a machine asking to join shows above
  the session list, approved or rejected in a sheet after comparing its
  key.
- **Starting and stopping agents**: + on a group (a tmux or Rex session, a
  herdr workspace), or New agent in a session's actions, opens a pi
  beside it; New agent by the counts, on every list, beside one of the
  list's pis, the most recent that can, or through a computer's launcher.
  The sheet asks the name first ("What is it for?"): the session's name in
  the list, given with Rename once the new pi connects, and its window's
  or tab's; empty, its first message names it and its window takes the
  folder's name. Under it two lines: Folder, the pi's beside it (else the
  computer's most recent), and Opens in, where and how ("Opens in laptop ›
  work", "A new window in tmux session work"; a launcher's own words), each
  of whose Change opens a view of the sheet. The folder's: a search over
  every folder the computer's sessions have used, live then saved, the five
  it used last shown before a word is typed; a path starting with ~ or /
  is a folder of one's own, checked on the computer (`CheckFolder`) 300 ms
  after the last key, "Use this folder" off until it answers yes. Where it
  opens has Change only when there is a choice: the places by computer,
  each group by its name and what it opens as, a launcher's as "On its
  own", and the computers where none can start one, saying why. Between
  the name and the folder, Agent: a choice of the agents the computer
  lists, where it lists more than one; where it lists one or none (it
  lists each agent that has run there and is still installed, and a
  PiRC from before the list lists none and starts pi), that agent,
  saying so, so that the sheet always says what starts. Start, with the agent's name,
  opens the agent, then its chat; Quit, with the agent's name, in
  the actions. Reason: the
  old sheet listed every folder a computer had ever used, which grew
  without end, and asked the name last, as the window's only; what the
  agent is for is what one has in mind, and what the list shows. A session that has ended keeps
  its name in the header, marked Ended, and says so in the composer's
  place, with where it ran and Resume in a new agent: a pi in its folder,
  beside one still running in its tmux session or herdr workspace, or
  else on its machine, which once it connects finds the conversation
  among its saved sessions by pi's ID for it and resumes it (List past
  sessions, then Resume) before its chat opens; with none there, how to
  start pi again.
- **Machines that start agents with no pi running** (`design.md`,
  section 4): a machine's launcher (`starts_agents`) is never a session,
  in the list, its counts, search or notifications; it is a place to
  start one, after the machine's groups, so the default only where no pi
  there could open one, named by its label ("nas · new tmux window") and
  its line ("A window in tmux session pirc"). The folders are the
  machine's saved sessions', the most recent chosen. A machine with a launcher and no sessions
  stays listed: one row, "No agents yet · Start one" with +, whose
  page says "No agents running" over New agent; with the launcher gone
  (this page remembers when), "Can't start one: offline since 14:02",
  the + dimmed but answering why. A machine's page says when a newer PiRC
  is out ("run pi update there"). The word launcher is not shown.
- **pi's questions** (`design.md` section 8): a dialog an extension shows
  in pi's terminal shows in the app too, answered there or in the
  terminal. The question takes the composer's place while it waits, under
  "pi asks", its text kept as written, indented and bracketed blocks as
  code, wrapped so that a command asked about is read whole before Yes
  (never cut off in a box that scrolls sideways, as the chat's code is),
  and "Name: value" lines as a label and value; a yes or no and a
  select's options (tinted with the accent: a grey fill is a button that
  cannot be pressed) go with an optional note for pi, "Dismiss and stop turn"
  (in red, and asked first: "Stop the turn?", since a stray tap by the
  header would end the turn) closes the question and stops pi's turn;
  with no turn running (a command's dialog, such as /mcp's), "Dismiss"
  alone closes it as Escape would,
  an input's text is the answer, a questionnaire (the model's
  ask_user_question, `design.md`, section 8) is asked a question at a
  time, as its own dialog asks it: a step for each by its label, marked
  ✓ once answered and chosen with a tap; the question with "Pick one" or
  "Pick any", the options the model wrote with the line on each (one it
  marks "(Recommended)" with a badge), picked as one (round marks, which
  moves on to the next unanswered question) or any (square), a number key
  picking on a computer, and a field for the person's own words; Back and
  Next, and on the last step a note for the whole and Send, which says
  what is still unanswered ("Answer Checks to send."). Reason: all of the
  questions at once ran past the dock's height on a phone, with Send
  greyed for no reason shown; and one only pi's terminal can answer says so, with where pi
  runs and its folder, and, while a turn runs, Stop, which ends the turn
  but leaves the dialog open in the terminal (a command's dialog, such as
  /mcp's, has no turn to stop); the tool call
  it holds up says "Waiting for you". `?` in the accent colour marks a
  session that asks, in the list and the chat, and the list's counts
  count each session once, asking before working before new, so that
  they add up.
- **Other extensions' messages and widgets** (`design.md`, section 8),
  as the apps show them (`src/Extensions.tsx`): a message one put in the
  conversation, such as a background agent's result, in the chat as a
  framed card apart from pi's replies, under its kind in small mono
  ("subagent-notify"), its text as markdown, with its images, a long one
  folded to its first six lines with "Show all · 3 more lines" (never
  inside a code block: `src/fold.ts`, `fold.dart`), found by Find and
  said to a screen reader as it comes; plan mode's proposed plan (the
  result of its plan_mode_complete call, the whole plan in Markdown) as a
  card of its own headed "Proposed plan", whole, never folded among the
  tools, so that it is read above the question of what to do with it
  (`core/chat.ts`, `isPlan`; `chat.dart`);
  their widgets (a todo list, running agents) where pi's terminal has
  them, over the message box or, those pi shows below its input, under
  it, each its own card in the terminal's lines, unwrapped and scrolling
  past a few: the status signs in their colours (✓ done, ◐ and a
  spinner's frame working, ○ waiting, ✗ failed), the tree drawing dim, a
  tree's first line ("● Todos (2/4)") the card's heading, which folds it
  for the visit (`src/widgetlines.ts`, `widget_lines.dart`); and their
  status texts under the box, as pi's footer, each a small chip. Those
  show what is true now, not the conversation, and stay out of the way
  while pi asks something. Reason: the lines were drawn for a terminal's
  colours, which do not come; without them a todo list's done and
  waiting tasks looked alike, and widgets ran together in one box.
- **Tool cards**: a tool's time, counting while it runs and shown from a
  second up; a command's exit status beside it when it failed; an edit's
  diff in place of its arguments.
- **Code**: highlighted, with Copy on each block and on each finished
  reply (below).
- **Drafts**: what is being written in a chat is kept in the browser, per
  device, for a week and for the hundred chats written in most recently;
  sending clears it.
- **Read marks**: one per conversation, on every device, where its
  computer keeps them (SessionInfo.read_at): opening a chat, or a reply
  coming while it is shown, reads it to its latest message, and Mark as
  read or unread sets it, for the computer to tell every device. A page
  or app in the background reads nothing. A computer that keeps none
  leaves each browser and app its own marks. Reason: a session read on
  the phone still showed as unread in the browser.
- **Images and files in prompts** (below).

**Code in replies**: highlighted by highlight.js's
grammars through `rehype-highlight`, beside react-markdown, only where the
reply names the language (guessing it is slow and often wrong). It is a
third of the page's size again, so it is fetched the first time a code
block shows, and blocks are highlighted once it has come; the page itself
stays as it was. The tokens take the palette's colours, so light and
dark follow.
Copy on a code block copies the code; Copy under a reply that ends a turn
copies the reply as the Markdown it was written in. A block shows its file
beside its language when the reply names one after the opening fence
(```` ```ts src/a.ts ````, `title="…"`, `file=` or `filename=`, or
```` ```ts:src/a.ts ````), or names only a file, whose extension is then
the language; a long path loses its start, so that the file's name shows.

**Images in prompts**: up to four in a message,
chosen with the button beside the box, pasted, or dropped anywhere on the
page. The page shrinks each to fit 2000 by 2000 pixels (pi's own limit,
so pi does not shrink it again) and sends it as a JPEG, or as a PNG where
that is under 1.5 MB (most screenshots); a small PNG, GIF or WebP that
fits already goes as it is. Each is at most 2 MiB, so a prompt with four
stays well within one relay frame; the server refuses more, larger, or
another type (SVG, which a browser would run as a page, included). They
travel inline in the prompt, so the extension needs no change for them.
Reason: a phone photo is 4 to 12 MB, which takes seconds over mobile data
and would need every limit raised, and pi would shrink it anyway;
shrinking in the browser also turns HEIC into something pi reads.
Images are not kept with a draft.

A message's images show as thumbnails that open full screen, whoever
sent them (the app, pi's terminal, another client). The server keeps
them in memory as they come with the messages, by a key made from their
content so that history fetched again keeps one copy, 32 MB for all
sessions, the least recently shown going first; one gone, or left out of
a message for size, shows as a placeholder. Reason: what was sent is part
of the conversation, and the images reach the server anyway. When the
session's model is known not to take images, the composer says so.

**Files in prompts**: any other file, for a session whose requests include
`attachment_chunk` (design.md, "A client's files"); for any other session
the button beside the box takes images only, and a file dropped or pasted
is refused with why. A message's files come to 10 MiB at most, the
extension's cap, and 20 files; the composer shows each as a chip with its
name and size, removable, and says why a file that would pass the cap was
not added. An image stays an image, shrunk as above; one the browser
cannot draw goes as a file. A message may be files alone. The page sends
them to the server in the prompt's JSON, base64, as images go, within the
prompt's body limit; the server sends each file's bytes to the session
first, in `AttachmentChunk`s of 512 KiB from offset 0, then the prompt
naming them, each file's id the request's ID and its place, so a retry
restarts the same ids. A retry of a prompt the session accepted sends no
pieces again, since the session answers it from what it kept. Reason:
base64 in JSON costs a third more on the wire, at most about 13 MiB, and
keeps one request per message, retried whole, with nothing kept on the
server between requests; an upload of its own would need storage, ids and
expiry here for no gain at this size.

**Files sent ahead**: in the hosted web client, to a session whose
computer speaks the session model (section 7), a message's files go up to
512 MiB together, unshrunk (a video, any file; a photo picked as an image
is still shrunk as above). The page does not read them into the message:
before the prompt, each goes straight to the computer as `Upload` parts of
256 KiB under a random ref (session.proto, Upload), read from the file a
part at a time, four on their way at once, each answered; the prompt then
names each by its ref. The bubble shows each file with how far it has
gone, a preview of a video or picture, and the time left, with "Keep this
tab open"; the session's row says what is sending and how far. The
channel to the computer dropping pauses it ("Paused · picks up where it
stopped"); when the computer is back within 15 minutes, as long as pircd
keeps what came, it goes on from the last part answered. A part past what
the computer holds is refused saying how many bytes it has, and it goes
on from there. A refusal that does not pass (no room on the computer's
disk, the device's uploads full, an older PiRC refusing a large file)
fails the message with the computer's reason, and Retry sends it again
under the same refs, leaving out a file the computer holds whole. ✕ on a
file, or Dismiss, stops it. A message on its way stays when another chat
is opened, and the page does not reload for a new version until its files
have gone. Reason: a message's files in its JSON, base64, held whole in
the page, stop at a size a phone's photos pass; parts read as they go
hold one part at a time, and the computer, not a server of PiRC's, keeps
what came so that a pause costs nothing sent.

A message's files show as chips in its bubble, sent or still pending, by
name and size, from History (`UserMessage.attachments`); they do not
open, since only their names come back. The session list names a message
of files alone by its file, or as "N files"; images come first.

## 7. The hosted web client

A browser on a hosted account is a client of its own: the page talks to the
relay directly, with its own keys, and there is no server of PiRC's between
them (`e2e.md`, sections 2, 6 and 7). It joins an account whose phone adds
it, free, and never makes an account (design step 14, decision 1).

**Its build** is apart from the self-hosted one: `web/page/hosted.html`,
built by `vite.hosted.config.ts` into `dist-hosted/`, or by
`sh/build.sh web-hosted <dir>` with the licences and the version, as
static files for a host such as Cloudflare Pages: `index.html` at the
root, every address it does not have answered with it (a chat's is
`/s/<id>`), its code under `/assets/` named by content, and `_headers`
for the HTTP headers. The build is reproducible, so what a site serves
can be checked against a tag's build file by file. Once joined, it shows
the self-hosted page's own screens, which talk to the same session API
(`server/sessions-api.ts`: the snapshot, the event stream, the commands)
run inside the page instead of on a server (`hosted/engine.ts`), over the
same Client (`core/client.ts`). The Client reads v1alpha1 frames; the
hosted sessions (`core/hosted/sessions.ts`, the app's
`hosted/sessions.dart` in TypeScript) turn the account's sealed
announcements, its channels to each pi process (`relay-client/channel.ts`)
and its names into those frames, and the Client's requests into channel
messages. Its own code is `web/page/src/hosted/`. The page carries its
Content Security Policy in `hosted.html`: its own files only, the relay
over `wss:`, WebAssembly for libsodium, the chat's images as blobs,
each typed only as an image type a prompt takes, since a blob is the
page's own origin, and a file from the computer shown in a frame of a
blob (`frame-src blob:`, a PDF in the browser's own viewer). `_headers`
sends the same policy as a header, with what only a header can say: no
other site may frame the page (`frame-ancestors 'self'`: the page's own
blob frames take on its policy, and WebKit refuses them under `'none'`),
with no referrer, `nosniff`, and the
camera, microphone and location refused. A deployment may narrow
`connect-src` there to its relay alone. The relay a new join goes to
is named in `hosted.json`, which the deployment serves beside the page:
`{"relay": "wss://relay.pirc.dev"}`; a joined browser keeps the relay it
joined.

**What the person sees:**

- **A browser that cannot hold the keys** (no WebCrypto Ed25519 or X25519,
  or no IndexedDB that keeps its keys, as in older browsers): "This browser
  can't hold PiRC's keys", with what it lacks and which browsers do.
- **Add this browser**: the code as a QR code, its text with Copy under it,
  and how to use it: on the account's phone, Settings, Add a device, scan
  or paste. It works once, for ten minutes; a failed or expired join says
  why and offers a new code. The page has to stay open until the phone
  confirms. Once the phone has the code: "Confirm on your phone".
- **The sessions**, as the self-hosted web app shows them: the list, a
  chat, prompts, the actions. Settings lists the computers and the phones
  and browsers without changing them, since the account's phone adds,
  renames and removes them, and offers Leave this account in place of
  signing out; web push is not offered. In Safari outside an installed
  app, Settings says to add it to the Dock or Home Screen, since Safari
  deletes a site's storage after seven days without use.
- **Your phone removed this browser**, when the phone's newest list leaves
  it out, whether the browser was open then or learns it at its next login
  (the relay gives a removed key the newest version, then refuses it), with
  Join again, which makes new keys.
- **This browser stopped, to be safe**, when the phone signed two versions
  of the list with one counter, with Join again.
- **Leave your account?**: the browser tells the relay it leaves
  (`LeaveAccount`), then forgets its keys and its account, told or not; the
  phone, told by the relay that it left, takes it off the list by itself
  (docs/e2e.md, section 3).

**What it keeps**, in IndexedDB, one record, written whole by a join and
changed only by a newer list, an ending or leaving: the signing key as a
WebCrypto key pair that cannot be exported, the channel and box keys
encrypted under a WebCrypto AES-GCM key that cannot be exported
(`e2e.md`, section 2), the relay's origin, the account ID, the phone's key
and name, the newest version of the list, and whether it ended (removed,
or a conflict). Nothing is written before the phone approves, so a failed
join leaves nothing.

**Tabs share the record.** Each change is one transaction that reads it
and writes it back: a newer list and the removal or conflict it brings are
written together, and a list held that already leaves the browser out
counts as its removal. Leaving and Join again forget only the record of
the keys the tab holds, never one another tab has since made. A tab that
changes the record tells the others (`BroadcastChannel`), which follow at
once: a removal, a new join or leaving shows in every tab; each also reads
the record again at every login. The page asks the browser to keep its
storage (`navigator.storage.persist`).

**On the relay** it does what a computer does with the list: takes a newer
version signed by the account's phone, gives the relay its own when the
relay's is older, and stops on a version without it or a conflict.

**Tests**: `web/test/hosted-pi-page.test.ts` runs the page in Chromium,
Firefox and WebKit with a real pi joined by `/pirc join`: the session
listed, opened, sent a prompt with a file, pi's reply shown, the file
saved where pi was told, with its bytes, and the chat shown again when
reloaded on its address. The tests serve the build as Cloudflare Pages
does, its `_headers` included (`web/test/hosted-serve.ts`). `web/test/hosted-sessions.test.ts`
runs the hosted sessions under the Client in Node: a prompt, the reply,
the turn's notice, and a removal.
`web/test/hosted-page.test.ts` runs the page in Chromium,
Firefox and WebKit (Playwright) against the hosted relay and the test
phone, with one tab and with several; it is skipped where Playwright's
browsers are not installed. `web/test/hosted-offer.test.ts` holds the list's handling to cases.

