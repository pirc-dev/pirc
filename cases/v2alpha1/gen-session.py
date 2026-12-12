#!/usr/bin/env python3
# Writes cases/v2alpha1/session/ (run from the repository root:
# python3 cases/v2alpha1/gen-session.py cases/v2alpha1/session). Every
# expected state here is written out by hand, never computed by a reducer.
import json, os, sys

OUT = sys.argv[1]

def E(id, parent="", **kw):
    e = {"id": id}
    if parent: e["parent"] = parent
    e.update(kw)
    return e

def user(id, parent, text, **kw): return E(id, parent, user={"text": text, "from": 1}, **kw)
def agent(id, parent, *blocks, **kw):
    return E(id, parent, agent={"blocks": [{"kind": k, "text": t} for k, t in blocks], "stopReason": 1}, **kw)
def call(id, parent, name, inp, **kw): return E(id, parent, call={"name": name, "kind": 6, "summary": inp, "input": inp}, **kw)
def result(id, parent, cid, out, status=3, **kw): return E(id, parent, result={"callId": cid, "status": status, "output": out}, **kw)

def ev(**body): return {"event": body}
def appended(entries, leaf=None, child=None, live=None):
    a = {"entries": entries}
    if leaf is not None: a["leaf"] = leaf
    if child: a["childId"] = child
    if live is not None: a["live"] = live
    return ev(appended=a)
def moved(leaf, child=None, composer=None):
    m = {"leaf": leaf}
    if child: m["childId"] = child
    if composer: m["composerText"] = composer
    return ev(moved=m)
def state(**s): return {"state": s}
def rows(rs, child=None, missing=""):
    r = {"rows": rs, "missing": missing}
    if child: r["childId"] = child
    return {"rows": r}

def write(name, about, steps, holder=None):
    c = {"about": about}
    if holder: c["holder"] = holder
    c["steps"] = steps
    with open(os.path.join(OUT, name), "w") as f:
        json.dump(c, f, indent=2, ensure_ascii=False)
        f.write("\n")

INFO = {"sessionId": "s1", "agent": {"id": "claude-code", "name": "Claude Code", "version": "2.1.341", "adapterVersion": "0.7.0"},
        "folder": "/work/app", "startedAt": "1796900000000", "state": {"status": 2}, "deliveries": [2, 3, 4]}

# --- turn ------------------------------------------------------------------
u1 = user("u1", "", "Fix the failing test", turnId="t1", at="1796900001000")
live_r = {"replies": [E("r1", agent={"model": "claude-sonnet-5-5"})]}
a1 = agent("a1", "u1", (2, "The test expects 3."), (1, "I'll run it."), turnId="t1")
c1 = call("c1", "a1", "Bash", "npm test", turnId="t1")
live_c = {"tools": {"c1": {"status": 2, "turnId": "t1", "cancellable": True}}}
live_c2 = {"tools": {"c1": {"status": 2, "turnId": "t1", "cancellable": True, "output": "1 failing"}}}
x1 = result("x1", "c1", "c1", "1 failing\n", status=4, turnId="t1")
write("turn.json",
  "A turn as it streams. The prompt is appended. The reply is live while it is written: its blocks grow by ReplyText, a thinking block then a text one. When it ends, its entry (an id of its own) is appended with the Live that follows, which holds the tool it called: the reply leaves Live and the call enters the log in one event. The tool's output grows in Live, replaced whole. Its result is appended with Live emptied. A client pairs the call with its result (rows), and shows a call still in Live as running. The info is replaced whole.",
  [ev(info=INFO),
   appended([u1]),
   ev(live=live_r),
   ev(replyText={"replyId": "r1", "block": 0, "kind": 2, "text": "The test "}),
   ev(replyText={"replyId": "r1", "block": 0, "text": "expects 3."}),
   ev(replyText={"replyId": "r1", "block": 1, "text": "I'll run it."}),
   ev(replyText={"replyId": "r9", "block": 0, "text": "no such reply: ignored"}),
   ev(replyText={"replyId": "r1", "block": 3, "text": "two past the last: ignored"}),
   state(info=INFO, entries=[u1], leaf="u1",
         live={"replies": [E("r1", agent={"model": "claude-sonnet-5-5", "blocks": [{"kind": 2, "text": "The test expects 3."}, {"kind": 1, "text": "I'll run it."}]})]}),
   rows([{"id": "u1"}, {"id": "r1", "running": True}]),
   appended([a1, c1], live=live_c),
   ev(live=live_c2),
   state(info=INFO, entries=[u1, a1, c1], leaf="c1", live=live_c2),
   rows([{"id": "u1"}, {"id": "a1"}, {"id": "c1", "running": True}]),
   appended([x1], live={}),
   ev(info={**INFO, "state": {"status": 1, "stopReason": 1}}),
   state(info={**INFO, "state": {"status": 1, "stopReason": 1}}, entries=[u1, a1, c1, x1], leaf="x1", live={}),
   rows([{"id": "u1"}, {"id": "a1"}, {"id": "c1", "result": "x1"}]),
  ])

# --- reply size ---------------------------------------------------------------
write("reply-size.json",
  "A live reply's caps (session.proto, Size): a ReplyText that would take a block past 64 KiB (65536 UTF-8 bytes, not characters: é is two) is dropped and the reply marked cut, and every later one to it is dropped, even one that would fit. On another reply, a ninth block is dropped the same way. `filler: n` stands for n letters x before the text.",
  [ev(live={"replies": [E("r1", agent={})]}),
   ev(replyText={"replyId": "r1", "block": 0, "filler": 65530}),
   ev(replyText={"replyId": "r1", "block": 0, "text": "xxxxé"}),
   state(live={"replies": [E("r1", agent={"blocks": [{"kind": 1, "filler": 65534, "text": "é"}]})]}),
   ev(replyText={"replyId": "r1", "block": 0, "text": "7"}),
   state(live={"replies": [E("r1", cut=True, agent={"blocks": [{"kind": 1, "filler": 65534, "text": "é"}]})]}),
   ev(replyText={"replyId": "r1", "block": 1, "text": "after the cut"}),
   state(live={"replies": [E("r1", cut=True, agent={"blocks": [{"kind": 1, "filler": 65534, "text": "é"}]})]}),
   ev(live={"replies": [E("r2", agent={"blocks": [{"kind": 1, "text": str(i)} for i in range(8)]})]}),
   ev(replyText={"replyId": "r2", "block": 8, "text": "ninth"}),
   ev(replyText={"replyId": "r2", "block": 0, "text": "!"}),
   state(live={"replies": [E("r2", cut=True, agent={"blocks": [{"kind": 1, "text": str(i)} for i in range(8)]})]}),
  ])

# --- rewind and branches -----------------------------------------------------
p1 = user("p1", "", "one"); q1 = agent("q1", "p1", (1, "1"))
p2 = user("p2", "q1", "two"); q2 = agent("q2", "p2", (1, "2"))
p3 = user("p3", "q1", "two, again"); q3 = agent("q3", "p3", (1, "2 again"))
write("rewind.json",
  "A rewind moves the leaf back to an entry written before; every entry stays held, and the conversation is the path from the new leaf. Moved's composerText is for the client's composer, not the state. A new prompt then starts a branch from there. A move back to the first branch needs nothing fetched: its entries are held. An entry sent again is the same entry, and is not taken twice. A move to an empty leaf leaves no conversation shown. An Appended with no entries and no leaf leaves the leaf as it is, and takes its Live.",
  [appended([p1, q1, p2, q2]),
   rows([{"id": "p1"}, {"id": "q1"}, {"id": "p2"}, {"id": "q2"}]),
   moved("q1", composer="two"),
   state(entries=[p1, q1, p2, q2], leaf="q1"),
   rows([{"id": "p1"}, {"id": "q1"}]),
   appended([p3, q3]),
   state(entries=[p1, q1, p2, q2, p3, q3], leaf="q3"),
   rows([{"id": "p1"}, {"id": "q1"}, {"id": "p3"}, {"id": "q3"}]),
   moved("q2"),
   rows([{"id": "p1"}, {"id": "q1"}, {"id": "p2"}, {"id": "q2"}]),
   appended([q2]),
   state(entries=[p1, q1, p2, q2, p3, q3], leaf="q2"),
   moved(""),
   state(entries=[p1, q1, p2, q2, p3, q3]),
   rows([]),
   moved("q3"),
   appended([], live={"tools": {"q3": {"status": 2}}}),
   state(entries=[p1, q1, p2, q2, p3, q3], leaf="q3", live={"tools": {"q3": {"status": 2}}}),
  ])

# --- compaction --------------------------------------------------------------
k = E("k1", "a2", compacted={"summary": "Fixed the test; the build is next.", "tokensBefore": "180000", "tokensAfter": "9000", "trigger": 2, "firstKept": "u2"})
u1b = user("u1", "", "Fix the test"); a1b = agent("a1", "u1", (1, "Fixed."))
u2 = user("u2", "a1", "Now the build"); a2 = agent("a2", "u2", (1, "Building."))
u3 = user("u3", "k1", "Go on")
write("compaction.json",
  "A compaction appends an entry: the summary, and (pi) the first entry the agent keeps from before it. Nothing before it is removed: the client shows it as history the agent no longer holds.",
  [appended([u1b, a1b, u2, a2]),
   appended([k]),
   appended([u3]),
   state(entries=[u1b, a1b, u2, a2, k, u3], leaf="u3"),
   rows([{"id": "u1"}, {"id": "a1"}, {"id": "u2"}, {"id": "a2"}, {"id": "k1"}, {"id": "u3"}]),
  ])

# --- aside -------------------------------------------------------------------
s1 = user("s1", "a1", "btw, what time is it?", aside=True); s2 = agent("s2", "s1", (1, "Noon."), aside=True)
write("aside.json",
  "A side question and its answer are entries marked aside, on the path like any other: the client shows them apart.",
  [appended([u1b, a1b]), appended([s1, s2]),
   state(entries=[u1b, a1b, s1, s2], leaf="s2"),
   rows([{"id": "u1"}, {"id": "a1"}, {"id": "s1"}, {"id": "s2"}])])

# --- unknown -----------------------------------------------------------------
w1 = E("w1", "", title="Web search", text="pirc relay end to end encryption")
c9 = E("c9", "w1", title="Shell", text="ls", call={"name": "shell", "kind": 99})
r9 = E("r9", "c9", result={"callId": "c9", "status": 42})
write("unknown.json",
  "An entry with no kind the client knows, as an older client receives a newer kind, is kept and shown from its title and text; open numbers a client does not know are kept as they are.",
  [appended([w1, c9, r9]),
   state(entries=[w1, c9, r9], leaf="r9"),
   rows([{"id": "w1"}, {"id": "c9", "result": "r9"}])])

# --- children (pircd) ----------------------------------------------------------
SUB1 = {"id": "sub1", "kind": 1, "title": "Run the tests", "detail": "general-purpose", "state": {"status": 2}, "canStop": True, "canMessage": True, "hasEntries": True}
SUB2 = {"id": "sub2", "parentId": "sub1", "kind": 1, "title": "Read the logs", "state": {"status": 2}, "hasEntries": True}
SH1 = {"id": "sh1", "kind": 3, "title": "npm run watch", "state": {"status": 2}, "outputRef": "out-sh1", "outputSize": "120"}
m1 = user("m1", "", "Run the tests", childId="sub1"); n1 = agent("n1", "m1", (1, "All pass."), childId="sub1")
m2 = user("m2", "", "Read the logs", childId="sub2")
write("children.json",
  "Children are replaced whole by id, ended ones kept with their state until removed. A child with hasEntries has a log of its own, its leaf in childLeaves (empty until its first entry). Its entries carry its childId. Removing a child takes its entries, its leaf and its own children (and theirs). This holder (pircd) holds every child's log.",
  [ev(child=SUB1), ev(child=SUB2), ev(child=SH1),
   state(children=[SUB1, SUB2, SH1], childLeaves={"sub1": "", "sub2": ""}),
   appended([m1, n1], child="sub1"), appended([m2], child="sub2"), appended([u1b]),
   state(children=[SUB1, SUB2, SH1], childLeaves={"sub1": "n1", "sub2": "m2"}, entries=[m1, n1, m2, u1b], leaf="u1"),
   rows([{"id": "m1"}, {"id": "n1"}], child="sub1"),
   ev(child={**SUB1, "state": {"status": 1, "stopReason": 1}}),
   state(children=[{**SUB1, "state": {"status": 1, "stopReason": 1}}, SUB2, SH1], childLeaves={"sub1": "n1", "sub2": "m2"}, entries=[m1, n1, m2, u1b], leaf="u1"),
   ev(childRemoved={"childId": "sub1"}),
   state(children=[SH1], entries=[u1b], leaf="u1"),
  ])

# --- children (client) ---------------------------------------------------------
write("client-children.json",
  "A client holds a child's log only once it expanded it (channel.proto ChildLog gave it the entries and leaf): Appended and Moved of other children are ignored, but for their Live, which every holder takes. A child with hasEntries gets no log at a client by itself. A snapshot that does not carry a child's leaf drops the client's entries of it (the channel no longer expands it). A ChildLog keeps only that child's entries (m2 is sub2's). A client that stops expanding a child drops its entries and leaf, and a page or an Appended of it still on its way is ignored.",
  [ev(child=SUB1), ev(child=SUB2),
   appended([m2], child="sub2", live={"replies": [E("r5", childId="sub2", agent={})]}),
   state(children=[SUB1, SUB2], live={"replies": [E("r5", childId="sub2", agent={})]}),
   {"childLog": {"childId": "sub1", "entries": [m1], "leaf": "m1"}},
   rows([{"id": "m1"}], child="sub1"),
   appended([n1], child="sub1"),
   moved("m2", child="sub2"),
   state(children=[SUB1, SUB2], childLeaves={"sub1": "n1"}, entries=[m1, n1], live={"replies": [E("r5", childId="sub2", agent={})]}),
   rows([{"id": "m1"}, {"id": "n1"}], child="sub1"),
   rows([{"id": "r5", "running": True}], child="sub2"),
   {"snapshot": {"children": [SUB1, SUB2], "entries": [u1b], "leaf": "u1"}},
   state(children=[SUB1, SUB2], entries=[u1b], leaf="u1"),
   {"childLog": {"childId": "sub1", "entries": [m1, m2], "leaf": "m1"}},
   state(children=[SUB1, SUB2], entries=[u1b, m1], leaf="u1", childLeaves={"sub1": "m1"}),
   {"dropChildLog": "sub1"},
   {"page": {"upto": "n1", "entries": [m1, n1]}},
   appended([n1], child="sub1"),
   state(children=[SUB1, SUB2], entries=[u1b], leaf="u1"),
  ], holder="client")

# --- snapshot ----------------------------------------------------------------
c2 = call("c2", "a1", "Bash", "make")
x2 = result("x2", "c2", "c2", "ok")
write("snapshot.json",
  "A client taking a snapshot (channel.proto Snapshot; session.ts applySnapshot) keeps the entries it holds, since an entry never changes, adds the snapshot's after them, and takes everything else from the snapshot: the leaf, Live, requests, the rest. Here the client held u1, a1, the call c2 and a reply in Live; pircd restarted meanwhile and its snapshot holds only the latest entries (c2, x2), the call ended, the reply gone. The client's path is whole again (u1 to x2) with nothing fetched, and the running tool and live reply are gone.",
  [appended([u1b, a1b, c2], live={"replies": [E("r1", agent={"blocks": [{"kind": 1, "text": "Mak"}]})], "tools": {"c2": {"status": 2}}}),
   {"snapshot": {"entries": [c2, x2], "leaf": "x2", "live": {}, "info": INFO}},
   state(info=INFO, entries=[u1b, a1b, c2, x2], leaf="x2", live={}),
   rows([{"id": "u1"}, {"id": "a1"}, {"id": "c2", "result": "x2"}]),
  ], holder="client")

# --- pages -------------------------------------------------------------------
L = [user(f"e{i}", f"e{i-1}" if i > 1 else "", f"m{i}") for i in range(1, 9)]
b6 = user("b6", "e5", "other branch")
write("page.json",
  "A page (session.proto Page) is the path up to the entry the client lacks; the client keeps each entry of it it does not hold, whenever it comes. rows' `missing` is what the client asks for next (empty: it has the start). Here the client starts from a snapshot of e6 to e8 and asks for e5. Before the answer comes, the agent moves to a branch b6 off e5 that the client never had: the leaf is not held, so missing is b6 itself. The page up to e5 then comes and is taken (it is still right); the page up to b6 comes and is taken; a page sent twice changes nothing; one of a child not held is ignored.",
  [{"snapshot": {"entries": L[5:], "leaf": "e8"}},
   rows([{"id": "e6"}, {"id": "e7"}, {"id": "e8"}], missing="e5"),
   moved("b6"),
   rows([], missing="b6"),
   {"page": {"upto": "e5", "entries": L[2:5], "more": True}},
   rows([], missing="b6"),
   {"page": {"upto": "b6", "entries": [L[3], L[4], b6], "more": True}},
   rows([{"id": "e3"}, {"id": "e4"}, {"id": "e5"}, {"id": "b6"}], missing="e2"),
   {"page": {"upto": "b6", "entries": [L[3], L[4], b6], "more": True}},
   {"page": {"upto": "e2", "entries": L[0:2]}},
   {"page": {"upto": "m1", "entries": [m1]}},
   state(entries=L[5:] + L[2:5] + [b6] + L[0:2], leaf="b6"),
   rows([{"id": f"e{i}"} for i in range(1, 6)] + [{"id": "b6"}]),
   moved("e8"),
   rows([{"id": f"e{i}"} for i in range(1, 9)]),
  ], holder="client")

# --- a call that never ended ---------------------------------------------------
c3 = call("c3", "u1", "Bash", "sleep 100")
write("stopped.json",
  "A call is running while Live holds it. The person stops the turn and the agent writes no result: the call leaves Live, and the client shows it as ended without a result, not as running.",
  [appended([u1b, c3], live={"tools": {"c3": {"status": 2}}}),
   rows([{"id": "u1"}, {"id": "c3", "running": True}]),
   ev(live={}),
   rows([{"id": "u1"}, {"id": "c3"}]),
   state(entries=[u1b, c3], leaf="c3", live={})])

# --- a result held without its call --------------------------------------------------
c4 = call("c4", "u1", "Bash", "make"); x4 = result("x4", "c4", "c4", "ok"); a4 = agent("a4", "x4", (1, "Built."))
write("result-alone.json",
  "A client holding a result whose call it has not paged in yet shows the result on its own, and the call it lacks is what it asks for. Once the page brings the call, the result goes with its call. A call with its result on the path is not running, even while Live still names it (the result is what ended it).",
  [{"snapshot": {"entries": [x4, a4], "leaf": "a4", "live": {"tools": {"c4": {"status": 2}}}}},
   rows([{"id": "x4"}, {"id": "a4"}], missing="c4"),
   {"page": {"upto": "c4", "entries": [u1b, c4]}},
   rows([{"id": "u1"}, {"id": "c4", "result": "x4"}, {"id": "a4"}]),
  ], holder="client")
