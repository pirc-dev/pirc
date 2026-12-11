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
  the queue, actions) and the adapter's side (local link version 4). A
  `snapshot` step is a client taking a Snapshot's state whole; an `older`
  step a client given an OlderPage, `result` saying what it does with it
  (`taken`, `again` or `done`, as `protocol/session.ts` applyOlder), and
  `changed` that it applied a Snapshot, Replace or Truncate (or ChildItems
  of the page's child) since asking.

## Common shapes

Frames are Protocol Buffers' JSON form, 64-bit integers as strings.

- A `ChannelFrame` (`v1alpha2`) whose `v2` holds a client's or the
  host's v2 frame is given decoded: `{"v2": <ClientFrame>}` from a client,
  `{"v2": <HostFrame>}` from the computer. Frames of today's protocol on
  the same channel are given as `v1alpha2/channel.proto` has them.
- A device is named by its key ID on the account's list, shortened in
  cases to `dev-a`, `dev-b`: the `client` pircd's welcome gives it, and
  the name in `UserMessage.client` and `RequestClosed.answered_by`.
- Items here carry only an `id` and a `text`, `childId` when a child's;
  `"filler": n` in an item stands for n letters `x` of text, so that large
  items fit in a file. What a client does with an item is `session/`'s.

## Channel and computer cases

A file is `{"about", "steps": [...]}`. Several channels are told apart
by `"on"`: `"a"` when absent. Each step is one of:

```
{"open": "b"}                                   a channel opens (its list taken)
{"client": <frame>, "on"?}                      a client sends a frame
{"computer": [<frame>...], "on"?}               what the computer sent on that channel since the last check
{"closed": "INVALID" | null, "on"?}             how the channel ended, or that it has not
{"hold": true} / {"take": true}                 the client stops counting what it takes / counts again (as in channel/)
{"adapter": {"instance", <local frame>}}        an adapter sends pircd a local link frame (version 4)
{"toAdapter": [{"instance", <local frame>}]}    what pircd sent adapters since the last check
{"computerIs": <Computer>}                      the computer, as pircd makes it from manifests and versions, changes
{"launched": <launch> | null}                   what pircd launched since the last check, or nothing
{"restart": true}                               pircd restarts: a new epoch (e2, e3...), and adapters must send their sessions again
```

Local frames are `local.proto`'s, shortened: `snapshot` (`session`,
`state`, `moreBefore`), `events` (`session`, `events`), `reply` (the
`command` it answers, numbered from 1 in the order pircd sent them, and
the `reply`), `historyPage` (the `request` it answers), and pircd's
`command` (`session`, `client`, `command`) and `history`. An adapter's
catalogue, run by its manifest to list past sessions while none of its
sessions runs, is the instance `catalogue:<agent>`, with `pastSessions`
both ways.

Epochs are `e1` for pircd's first run in a file, `e2` after a restart.
After the last step nothing may have been sent, or passed to an
adapter, that a check did not see.

A reply's codes are `Rejection`'s (`session.proto`): from pircd itself, 1
invalid (no such agent, folder, launcher), 2 busy (another answer to the
request is with the agent: retryable), 4 gone, 6 conflict (answered
first by another, or an earlier revision), 7 too many (subscriptions), 8
not offered (an agent that cannot be launched here, anything marked at
the computer). Commands and computer requests carry an
`idempotencyKey`; items an `order`.

A snapshot's reason, open numbers: 1 new (no position), 2 epoch (pircd
restarted since), 3 window (the position is older than pircd keeps), 4
slow (events were dropped for a slow client), 5 adapter (the adapter
sent the session whole again), 6 newer (an event newer than the client's
minor stood in place). A part's status: 1
current, 2 update advised, 3 below what this pircd serves fully.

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
