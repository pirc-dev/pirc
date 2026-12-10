# Session protocol v2alpha1: shared cases

What pircd and every client must do with the same input, for the session
protocol `pirc.v2alpha1` (`proto/pirc/v2alpha1`). Written before the
schema; the schema is made to fit them, then every implementation is.

- `channel/`: the host side on a hosted relay's channel: saying v2 is
  served, the client's hello, the computer and its sessions, subscribing,
  catching up, sending and the replies, the first answer winning.
- `computer/`: the computer itself: its agents, launchers and versions,
  launching an agent, checking a folder, past sessions.
- `selfhosted/`: the same over a self-hosted relay (`v1alpha1`), where
  pircd holds one connection per agent's instance.
- `session/`: a session's content (items, requests, settings, children,
  the queue, actions) and the adapter's side (local link version 4).

## Common shapes

Frames are Protocol Buffers' JSON form, 64-bit integers as strings.

- A `ChannelFrame` (`v1alpha2`) whose `v2` holds a client's or the
  host's v2 frame is given decoded: `{"v2": <ClientFrame>}` from a client,
  `{"v2": <HostFrame>}` from the computer. Frames of today's protocol on
  the same channel are given as `v1alpha2/channel.proto` has them.
- Sessions are named `{"instance", "session"}`: the agent's instance (its
  adapter's process) and the session's ID within it.
- A device is named by its key ID as the account's list has it, shortened
  in cases to `dev-a`, `dev-b`.
- An item, a session's state and its changes are the session half's
  (`session/`, `session.proto`). The cases here hold them as small
  stand-ins, `{"id", "final", "text"}` for an item, and check only that
  pircd passes them where they belong, in order, under the right `seq`.

## Channel cases

A file is `{"about", "steps": [...]}`. Several channels are told apart
by `"on"`: `"a"` when absent. Each step is one of:

```
{"open": "b"}                                   a channel opens (its list taken, list_state sent)
{"client": <frame>, "on"?}                      a client sends a frame
{"computer": [<frame>...], "on"?}               the frames the computer sent on that channel since the last check
{"closed": "INVALID" | null, "on"?}             how the channel ended, or that it has not
{"adapter": {"instance", "event"}}              an adapter tells pircd something (local link v4)
{"toAdapter": [{"instance", "message"}]}        what pircd passed to adapters since the last check
{"restart": true}                               pircd restarts: a new epoch; adapters connect again with their sessions
{"wait": ms}                                    time passes
{"hold": true} / {"take": true}                 the client stops counting what it takes / counts again (as in channel/)
{"launched": <launch> | null}                   what pircd launched since the last check, or that it launched nothing
```

A send's reply is `accepted`, with what the request gives back (`item`
for a prompt's user message, `older`, `launch`, `pastSessions`), or
`rejected` with a code, a reason to show, and for an answer too late,
`by`: who answered first (`{"device"}`, `{"terminal"}`, `{"elsewhere"}`).

Codes, open numbers (an unknown one is shown by its reason):

| code | |
|---|---|
| 1 | invalid: the request does not fit (no such agent, folder, launcher, option) |
| 2 | already answered |
| 3 | expired |
| 4 | session gone |
| 5 | busy |
| 6 | unsupported: the agent or its adapter cannot do it, with why |
| 7 | at the computer only |
| 8 | timeout |
| 9 | the agent failed |
| 10 | too many (subscriptions on a channel, sends in flight) |

A snapshot's reason, open numbers: 1 new (no position given), 2 epoch
(pircd restarted; history after the client's last final item), 3 window
(the client's seq is older than pircd keeps), 4 rewritten (the client's
last item is gone, or what came before it was replaced), 5 slow (changes
were dropped for a slow client). Reasons 1, 3 and 4 carry the history
whole; 2 carries it after the item; 5 whole. Changes with no snapshot
mean the client's seq was in the window.

An adapter's events, in these cases' stand-in form:

```
{"session": {"session", "info"}}                a session starts or its summary changes
{"gone": {"session"}}                           it ends
{"change": {"session", "change"}}               one change to it: {"item": <item>}, {"request": {"id", ...}}, {"answered": {"request", "by"}}
{"history": {"session", "items", "after"?, "intact"?, "older"?}}   its history, whole or after an item, with a cursor for older items
{"older": {"session", "items", "next"?}}        a page of older items
{"reply": {"session", "accepted" | "rejected"}}  its answer to a request pircd passed it
{"computer": <computer>}                        (pircd's own instance) the computer changed
{"pastSessions": {"sessions", "next"?}}         (an agent's catalogue) its past sessions
```

What pircd asks adapters, in `toAdapter`: `history` (whole, or `after`
an item), `older` (by cursor), `request` (a client's send, with its
`origin`), `pastSessions`. Each item's ID is the adapter's, taken from
the agent's own (pi's entry IDs, Claude Code's message uuids), so that
it survives a restart of pircd. An adapter answers `history` after an
item with `intact`: whether that item is still in the history and
nothing before it was replaced.

After the last step nothing may have been sent, or passed to an
adapter, that a check did not see.

## Computer cases

The same steps; the computer's own state is the `computer` frame, and
requests to it are a `send` that names no session.

A part's status, open numbers: 1 current, 2 update advised, 3 below the
supported version.

## Self-hosted cases

`{"relay": <v1alpha1 Frame>}` in and `{"relayOut": [<Frame>...]}` out
replace channels: what reaches pircd's connections and what they send,
each naming the connection's instance. A `Routed` frame's payload is
given decoded, as a SessionMessage, whose `v2` is given decoded too;
`{"derived": true}` stands for today's broadcast pircd derives for
older clients, checked by `session/`. A client's side is `{"client"}`
for what it sends, `{"clientIn"}` for what reaches it, and
`{"clientSpeaks": 1 | 2}` for the protocol it then uses with that
session.
