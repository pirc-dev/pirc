// The log under everything at once. An agent writes entries, streams
// replies, runs tools, rewinds, moves between branches, compacts and runs a
// subagent; its adapter passes events to pircd and answers pages from the
// agent's file; pircd holds only its cap, restarts now and then, and passes
// events on; clients drop and come back, one with the subagent expanded,
// and page back with answers arriving late and in any order. Every client,
// once caught up, must show exactly the agent's conversation, and at every
// moment hold only entries that are on the agent's path as the client
// knows it.
import { clone, create, type MessageInitShape } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyChildLog,
  applyEvent,
  dropChildLog,
  applyPage,
  applySnapshot,
  conversation,
  emptyState,
  type Entry,
  EntrySchema,
  type Holder,
  LiveSchema,
  type LiveTool,
  LiveToolSchema,
  type Page,
  pageFrom,
  rows,
  type SessionEvent,
  SessionEventSchema,
  type SessionState,
  SessionStateSchema,
  trim,
} from "../session.ts";

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const ev = (body: MessageInitShape<typeof SessionEventSchema>["body"]) => create(SessionEventSchema, { body });
type Kind = MessageInitShape<typeof EntrySchema>["kind"];
const CHILD = "c1";
const pircdHolder: Holder = { allChildren: true };
const clientHolder: Holder = { allChildren: false };

// The agent and its file: every entry it ever wrote, and where it stands.
class Agent {
  file = new Map<string, Entry>();
  leaf = "";
  childLeaf = "";
  live = create(LiveSchema);
  n = 0;
  constructor(private r: () => number, private emit: (e: SessionEvent) => void) {}
  private entry(kind: Kind, parent = this.leaf, childId = ""): Entry {
    return create(EntrySchema, { id: `e${++this.n}`, parent, childId, kind });
  }
  private append(es: Entry[], live = this.live) {
    for (const e of es) this.file.set(e.id, e);
    this.leaf = es.at(-1)!.id;
    this.live = live;
    this.emit(ev({ case: "appended", value: { entries: es, leaf: this.leaf, live: clone(LiveSchema, live) } }));
  }
  private reply() {
    return this.live.replies.find((r) => !r.childId);
  }
  step() {
    const x = this.r();
    const tools = Object.keys(this.live.tools);
    const reply = this.reply();
    if (reply) {
      // A reply being written: more text, or it ends.
      if (x < 0.6) {
        const m = reply.kind.value as { blocks: { kind: number; text: string }[] };
        if (m.blocks.length) m.blocks[0]!.text += "x";
        else m.blocks.push({ $typeName: "pirc.v2alpha1.AgentMessage.Block", kind: 1, text: "x" } as never);
        this.emit(ev({ case: "replyText", value: { replyId: reply.id, block: 0, text: "x" } }));
      } else {
        // The entry it becomes has an id of its own.
        const done = create(EntrySchema, { ...reply, id: `e${++this.n}`, parent: this.leaf });
        this.append([done], create(LiveSchema, { tools: this.live.tools }));
      }
      return;
    }
    if (x < 0.2) this.append([this.entry({ case: "user", value: { text: `u${this.n}` } })]);
    else if (x < 0.33) {
      const r = create(EntrySchema, { id: `live${++this.n}`, kind: { case: "agent", value: { blocks: [] } } });
      this.live = create(LiveSchema, { replies: [r], tools: this.live.tools });
      this.emit(ev({ case: "live", value: clone(LiveSchema, this.live) }));
    } else if (x < 0.46) {
      const call = this.entry({ case: "call", value: { name: "bash" } });
      const t: Record<string, LiveTool> = { ...this.live.tools, [call.id]: create(LiveToolSchema, { status: 2 }) };
      this.append([call], create(LiveSchema, { tools: t }));
    } else if (x < 0.52 && tools.length) {
      const id = tools[Math.floor(this.r() * tools.length)]!;
      const t = { ...this.live.tools, [id]: create(LiveToolSchema, { status: 2, output: this.live.tools[id]!.output + "." }) };
      this.live = create(LiveSchema, { tools: t });
      this.emit(ev({ case: "live", value: clone(LiveSchema, this.live) }));
    } else if (x < 0.64 && tools.length) {
      const id = tools[Math.floor(this.r() * tools.length)]!;
      const t = { ...this.live.tools };
      delete t[id];
      this.append([this.entry({ case: "result", value: { callId: id, status: 3 } })], create(LiveSchema, { tools: t }));
    } else if (x < 0.68) this.append([this.entry({ case: "compacted", value: { summary: "s" } })]);
    else if (x < 0.73 && this.leaf && !tools.length) {
      // A rewind: back some entries along the path.
      const p = pathOf(this.file, this.leaf);
      this.leaf = p[Math.max(0, p.length - 1 - Math.floor(this.r() * 40))]!.id;
      this.emit(ev({ case: "moved", value: { leaf: this.leaf } }));
    } else if (x < 0.76 && !tools.length) {
      // A move to any entry of the session's log written before.
      const ids = [...this.file.values()].filter((e) => !e.childId).map((e) => e.id);
      if (!ids.length) return;
      this.leaf = ids[Math.floor(this.r() * ids.length)]!;
      this.emit(ev({ case: "moved", value: { leaf: this.leaf } }));
    } else if (x < 0.9) {
      // The subagent writes.
      const e = this.entry({ case: "user", value: { text: `c${this.n}` } }, this.childLeaf, CHILD);
      this.file.set(e.id, e);
      this.childLeaf = e.id;
      this.emit(ev({ case: "appended", value: { entries: [e], childId: CHILD } }));
    } else if (x < 0.92 && this.childLeaf) {
      const p = pathOf(this.file, this.childLeaf);
      this.childLeaf = p[Math.max(0, p.length - 1 - Math.floor(this.r() * 10))]!.id;
      this.emit(ev({ case: "moved", value: { leaf: this.childLeaf, childId: CHILD } }));
    } else this.append([this.entry({ case: "user", value: { text: `u${this.n}` } })]);
  }
  // The adapter answers a page from the file.
  page(upto: string, limit: number): Page {
    const entries = pathOf(this.file, upto).slice(-limit);
    return { $typeName: "pirc.v2alpha1.Page", upto, entries, more: !!entries[0]!.parent };
  }
  // What the adapter sends pircd when it (re)connects: each path's tail.
  snapshot(limit: number): SessionState {
    const tail = (leaf: string) => (leaf ? pathOf(this.file, leaf).slice(-limit) : []);
    return create(SessionStateSchema, {
      entries: [...tail(this.leaf), ...tail(this.childLeaf)],
      leaf: this.leaf,
      childLeaves: { [CHILD]: this.childLeaf },
      live: clone(LiveSchema, this.live),
      children: [{ id: CHILD, hasEntries: true }],
    });
  }
}

function pathOf(file: Map<string, Entry>, leaf: string): Entry[] {
  const out: Entry[] = [];
  for (let id = leaf; id; id = file.get(id)!.parent) out.push(file.get(id)!);
  return out.reverse();
}

const shown = (s: SessionState, childId = "") =>
  rows(s, childId).rows.map((r) => `${r.entry.id}${r.result ? "+" + r.result.id : ""}${r.running ? "~" : ""}`);

type Msg = { event: SessionEvent } | { snapshot: SessionState } | { childLog: { entries: Entry[]; leaf: string } };

interface Client {
  s: SessionState;
  up: boolean;
  // Whether it has the subagent expanded.
  expands: boolean;
  inbox: Msg[];
  asked: Set<string>;
}

// A client that stopped expanding the child takes nothing of it still on
// its way (channel.proto, Expand).
function take(c: Client, m: Msg) {
  if ("event" in m) applyEvent(c.s, m.event, clientHolder);
  else if ("snapshot" in m) {
    c.s = applySnapshot(c.s, m.snapshot);
    if (!c.expands) dropChildLog(c.s, CHILD);
  } else if (c.expands) applyChildLog(c.s, CHILD, m.childLog.entries, m.childLog.leaf);
}

function run(seed: number, steps: number, cap: number) {
  const r = rng(seed);
  let pircd = emptyState();
  const clients: Client[] = [0, 1, 2].map((i) => ({ s: emptyState(), up: false, expands: i === 0, inbox: [], asked: new Set() }));
  // A child's page asked while expanded may come after the client stopped
  // expanding it: it is ignored then.
  // Pages in flight: answered later, in any order.
  const flying: { c: Client; p: Page }[] = [];
  // pircd passes on what a client holds: an unexpanded child's entries
  // stay with pircd (channel.proto, Changes).
  const toPircd = (e: SessionEvent) => {
    applyEvent(pircd, e, pircdHolder);
    trim(pircd, cap);
    for (const c of clients) {
      if (!c.up) continue;
      const b = e.body;
      if (!c.expands && (b.case === "appended" || b.case === "moved") && b.value.childId) {
        if (b.case === "appended" && b.value.live) c.inbox.push({ event: ev({ case: "live", value: b.value.live }) });
        continue;
      }
      c.inbox.push({ event: e });
    }
  };
  const agent = new Agent(r, toPircd);
  const connect = (c: Client) => {
    c.up = true;
    // pircd's snapshot: what it holds of the session's path, the live part,
    // and the expanded child's log.
    const snap = clone(SessionStateSchema, pircd);
    snap.entries = conversation(pircd).entries.map((e) => clone(EntrySchema, e));
    snap.childLeaves = {};
    if (c.expands) {
      snap.childLeaves[CHILD] = pircd.childLeaves[CHILD] ?? "";
      snap.entries.push(...conversation(pircd, CHILD).entries.map((e) => clone(EntrySchema, e)));
    }
    c.inbox.push({ snapshot: snap });
  };
  const restartPircd = () => {
    pircd = clone(SessionStateSchema, agent.snapshot(Math.max(1, Math.floor(cap / 2))));
    for (const c of clients) c.up = false;
    for (const c of clients) connect(c);
  };
  restartPircd();
  let checks = 0;
  const check = (c: Client, childId: string, leaf: string, at: string) => {
    if (!leaf) return;
    const truth = pathOf(agent.file, leaf).map((e) => e.id);
    const held = conversation(c.s, childId).entries.map((e) => e.id);
    assert.deepEqual(held, truth.slice(truth.length - held.length), `seed ${seed} ${at}`);
    checks++;
  };
  for (let i = 0; i < steps; i++) {
    const x = r();
    if (x < 0.55) agent.step();
    else if (x < 0.57) restartPircd();
    else if (x < 0.58) {
      // Client 0 stops expanding the subagent, or starts again: pircd
      // sends the child's log, then its events.
      const c = clients[0]!;
      c.expands = !c.expands;
      if (!c.expands) dropChildLog(c.s, CHILD);
      else if (c.up) c.inbox.push({ childLog: { entries: conversation(pircd, CHILD).entries.map((e) => clone(EntrySchema, e)), leaf: pircd.childLeaves[CHILD] ?? "" } });
    } else if (x < 0.62) {
      const c = clients[Math.floor(r() * clients.length)]!;
      if (c.up) {
        c.up = false;
        c.inbox = [];
      } else connect(c);
    } else if (x < 0.8) {
      // A client takes some of its inbox.
      const c = clients[Math.floor(r() * clients.length)]!;
      for (let k = Math.floor(r() * 5); k > 0 && c.inbox.length; k--) take(c, c.inbox.shift()!);
    } else if (x < 0.9) {
      // A client scrolls back: it asks for what is before its path's first
      // held entry, of the session or of the child it expands.
      const c = clients[Math.floor(r() * clients.length)]!;
      const m = conversation(c.s, c.expands && r() < 0.3 ? CHILD : "").missing;
      if (m && !c.asked.has(m)) {
        c.asked.add(m);
        flying.push({ c, p: pageFrom(pircd, m, 10) ?? agent.page(m, 10) });
      }
    } else if (flying.length) {
      const k = Math.floor(r() * flying.length);
      const { c, p } = flying.splice(k, 1)[0]!;
      applyPage(c.s, p, clientHolder);
      c.asked.delete(p.upto);
    }
    // At every moment: each client's path, as far as it holds it, is the
    // agent's path to the client's leaf: the same entries, none missing in
    // between, none from elsewhere. And it holds no entry of a child it
    // does not expand.
    for (const c of clients) {
      check(c, "", c.s.leaf, `step ${i}`);
      if (c.expands) check(c, CHILD, c.s.childLeaves[CHILD] ?? "", `step ${i} child`);
      else assert.ok(!c.s.entries.some((e) => e.childId), `seed ${seed} step ${i}: unexpanded child held`);
    }
    // Now and then, every client that is connected catches up: it then
    // stands where the agent stands, live part included.
    if (i % 97 === 96) {
      for (const c of clients) {
        if (!c.up) continue;
        while (c.inbox.length) take(c, c.inbox.shift()!);
        assert.equal(c.s.leaf, agent.leaf, `seed ${seed} step ${i}: leaf`);
        assert.deepEqual(c.s.live, agent.live, `seed ${seed} step ${i}: live`);
        if (c.expands) assert.equal(c.s.childLeaves[CHILD], agent.childLeaf, `seed ${seed} step ${i}: child leaf`);
        check(c, "", agent.leaf, `step ${i} caught up`);
      }
    }
  }
  // Catch up: deliver everything, connect everyone, page back to the start.
  for (const { c, p } of flying) applyPage(c.s, p, clientHolder);
  const truth = create(SessionStateSchema, {
    entries: [...agent.file.values()],
    leaf: agent.leaf,
    childLeaves: { [CHILD]: agent.childLeaf },
    live: agent.live,
  });
  for (const c of clients) {
    if (!c.up) connect(c);
    while (c.inbox.length) take(c, c.inbox.shift()!);
    for (const childId of c.expands ? ["", CHILD] : [""]) {
      for (let guard = 0; guard < 10_000; guard++) {
        const m = conversation(c.s, childId).missing;
        if (!m) break;
        applyPage(c.s, pageFrom(pircd, m, 10) ?? agent.page(m, 10), clientHolder);
      }
      assert.deepEqual(shown(c.s, childId), shown(truth, childId), `seed ${seed}: caught up ${childId}`);
    }
    assert.deepEqual(c.s.live, agent.live, `seed ${seed}: live`);
  }
  return { checks, entries: agent.file.size };
}

test("log: every client equals the agent, under everything at once", () => {
  let checks = 0;
  let entries = 0;
  const seeds = Number(process.env.SEEDS ?? 60);
  for (let seed = 1; seed <= seeds; seed++) {
    const o = run(seed, 3000, 1 + (seed % 40));
    checks += o.checks;
    entries += o.entries;
  }
  console.log(`${seeds} runs of 3000 steps: ${checks} checks, ${entries} entries written`);
});
