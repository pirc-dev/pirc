// TRIAL: the log model under everything at once. An agent writes entries,
// streams replies, runs tools, rewinds, moves between branches and
// compacts; its adapter passes events to pircd and answers pages from the
// agent's file; pircd holds only its cap, restarts now and then, and
// passes events on; clients drop and come back, and page back with answers
// arriving late and in any order. Every client, once caught up, must show
// exactly the agent's conversation, and at every moment hold only entries
// that are on the agent's path as the client knows it.
import { clone, create, type MessageInitShape } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyLog,
  applyPage,
  emptyLog,
  type Entry,
  EntrySchema,
  type LiveTool,
  LiveSchema,
  LiveToolSchema,
  type LogEvent,
  LogEventSchema,
  type LogHolder,
  type Page,
  pageFrom,
  path,
  trim,
  view,
} from "../log.ts";

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const ev = (body: MessageInitShape<typeof LogEventSchema>["body"]) => create(LogEventSchema, { body });
type Kind = MessageInitShape<typeof EntrySchema>["kind"];

// The agent and its file: every entry it ever wrote, and where it stands.
class Agent {
  file = new Map<string, Entry>();
  leaf = "";
  live = create(LiveSchema);
  n = 0;
  constructor(private r: () => number, private emit: (e: LogEvent) => void) {}
  private entry(kind: Kind, parent = this.leaf): Entry {
    return create(EntrySchema, { id: `e${++this.n}`, parent, kind });
  }
  private append(es: Entry[], live = this.live) {
    for (const e of es) this.file.set(e.id, e);
    this.leaf = es.at(-1)!.id;
    this.live = live;
    this.emit(ev({ case: "appended", value: { entries: es, leaf: this.leaf, live: clone(LiveSchema, live) } }));
  }
  step() {
    const x = this.r();
    const tools = Object.keys(this.live.tools);
    if (this.live.reply?.id) {
      // A reply being written: more text, or it ends.
      if (x < 0.6) {
        const m = this.live.reply.kind.value as { blocks: { kind: number; text: string }[] };
        if (m.blocks.length) m.blocks[0]!.text += "x";
        else m.blocks.push({ $typeName: "pirc.v2alpha1.AgentMessage.Block", kind: 1, text: "x" } as never);
        this.emit(ev({ case: "replyText", value: { itemId: this.live.reply.id, block: 0, text: "x" } }));
      }
      else {
        const done = create(EntrySchema, { ...this.live.reply, parent: this.leaf });
        this.append([done], create(LiveSchema, { tools: this.live.tools }));
      }
      return;
    }
    if (x < 0.25) this.append([this.entry({ case: "user", value: { text: `u${this.n}` } })]);
    else if (x < 0.4) {
      const reply = this.entry({ case: "agent", value: { blocks: [] } });
      this.live = create(LiveSchema, { reply, tools: this.live.tools });
      this.emit(ev({ case: "live", value: clone(LiveSchema, this.live) }));
    } else if (x < 0.55) {
      const call = this.entry({ case: "call", value: { name: "bash" } });
      const t: Record<string, LiveTool> = { ...this.live.tools, [call.id]: create(LiveToolSchema, { status: 2 }) };
      this.append([call], create(LiveSchema, { tools: t }));
    } else if (x < 0.62 && tools.length) {
      const id = tools[Math.floor(this.r() * tools.length)]!;
      const t = { ...this.live.tools, [id]: create(LiveToolSchema, { status: 2, output: this.live.tools[id]!.output + "." }) };
      this.live = create(LiveSchema, { tools: t });
      this.emit(ev({ case: "live", value: clone(LiveSchema, this.live) }));
    } else if (x < 0.75 && tools.length) {
      const id = tools[Math.floor(this.r() * tools.length)]!;
      const t = { ...this.live.tools };
      delete t[id];
      this.append([this.entry({ case: "result", value: { callId: id, status: 3 } })], create(LiveSchema, { tools: t }));
    } else if (x < 0.79) this.append([this.entry({ case: "compacted", value: { summary: "s" } })]);
    else if (x < 0.84 && this.leaf && !tools.length) {
      // A rewind: back some entries along the path.
      const p = pathOf(this.file, this.leaf);
      this.leaf = p[Math.max(0, p.length - 1 - Math.floor(this.r() * 40))]!.id;
      this.emit(ev({ case: "moved", value: { leaf: this.leaf } }));
    } else if (x < 0.87 && this.file.size && !tools.length) {
      // A move to any entry written before, on any branch.
      const ids = [...this.file.keys()];
      this.leaf = ids[Math.floor(this.r() * ids.length)]!;
      this.emit(ev({ case: "moved", value: { leaf: this.leaf } }));
    } else this.append([this.entry({ case: "user", value: { text: `u${this.n}` } })]);
  }
  // The adapter answers a page from the file.
  page(upto: string, limit: number): Page {
    const entries = pathOf(this.file, upto).slice(-limit);
    return { $typeName: "pirc.v2alpha1.Page", upto, entries, more: !!entries[0]!.parent };
  }
  // What the adapter sends pircd when it (re)connects: its path's tail.
  snapshot(limit: number): LogEvent {
    const entries = this.leaf ? pathOf(this.file, this.leaf).slice(-limit) : [];
    return ev({ case: "appended", value: { entries, leaf: this.leaf, live: clone(LiveSchema, this.live) } });
  }
}

function pathOf(file: Map<string, Entry>, leaf: string): Entry[] {
  const out: Entry[] = [];
  for (let id = leaf; id; id = file.get(id)!.parent) out.push(file.get(id)!);
  return out.reverse();
}

const ids = (h: LogHolder) => view(h).rows.map((r) => `${r.entry.id}${r.result ? "+" + r.result.id : ""}${r.running ? "~" : ""}`);

interface Client {
  h: LogHolder;
  up: boolean;
  inbox: LogEvent[];
  asked: Set<string>;
}

function run(seed: number, steps: number, cap: number) {
  const r = rng(seed);
  let pircd = emptyLog();
  const clients: Client[] = [0, 1, 2].map(() => ({ h: emptyLog(), up: false, inbox: [], asked: new Set() }));
  // Pages in flight: answered later, in any order.
  const flying: { c: Client; p: Page }[] = [];
  const toPircd = (e: LogEvent) => {
    applyLog(pircd, e);
    trim(pircd, cap);
    for (const c of clients) if (c.up) c.inbox.push(e);
  };
  const agent = new Agent(r, toPircd);
  const connect = (c: Client) => {
    c.up = true;
    // pircd's snapshot: what it holds of the path, and the live part.
    const p = path(pircd).entries;
    c.inbox.push(ev({ case: "appended", value: { entries: p, leaf: pircd.leaf, live: clone(LiveSchema, pircd.live) } }));
  };
  for (const c of clients) connect(c);
  let checks = 0;
  for (let i = 0; i < steps; i++) {
    const x = r();
    if (x < 0.55) agent.step();
    else if (x < 0.57) {
      // pircd restarts: it holds nothing until the adapter's snapshot.
      pircd = emptyLog();
      for (const c of clients) c.up = false;
      applyLog(pircd, agent.snapshot(Math.floor(cap / 2)));
      for (const c of clients) connect(c);
    } else if (x < 0.62) {
      const c = clients[Math.floor(r() * clients.length)]!;
      if (c.up) {
        c.up = false;
        c.inbox = [];
      } else connect(c);
    } else if (x < 0.8) {
      // A client delivers some of its inbox.
      const c = clients[Math.floor(r() * clients.length)]!;
      for (let k = Math.floor(r() * 5); k > 0 && c.inbox.length; k--) applyLog(c.h, c.inbox.shift()!);
    } else if (x < 0.9) {
      // A client scrolls back: it asks what is before its path's first held entry.
      const c = clients[Math.floor(r() * clients.length)]!;
      const m = path(c.h).missing;
      if (m && !c.asked.has(m)) {
        c.asked.add(m);
        flying.push({ c, p: pageFrom(pircd, m, 10) ?? agent.page(m, 10) });
      }
    } else if (flying.length) {
      const k = Math.floor(r() * flying.length);
      const { c, p } = flying.splice(k, 1)[0]!;
      applyPage(c.h, p);
      c.asked.delete(p.upto);
    }
    // At every moment: each client's path, as far as it holds it, is the
    // agent's path to the client's leaf: the same entries, none missing in
    // between, none from elsewhere.
    for (const c of clients) {
      if (!c.h.leaf) continue;
      const truth = pathOf(agent.file, c.h.leaf).map((e) => e.id);
      const held = path(c.h).entries.map((e) => e.id);
      assert.deepEqual(held, truth.slice(truth.length - held.length), `seed ${seed} step ${i}`);
      checks++;
    }
    // Now and then, every client that is connected catches up: it then
    // stands where the agent stands, live part included.
    if (i % 97 === 96) {
      for (const c of clients) {
        if (!c.up) continue;
        while (c.inbox.length) applyLog(c.h, c.inbox.shift()!);
        assert.equal(c.h.leaf, agent.leaf, `seed ${seed} step ${i}: leaf`);
        assert.deepEqual(c.h.live, agent.live, `seed ${seed} step ${i}: live`);
        const truth = agent.leaf ? pathOf(agent.file, agent.leaf).map((e) => e.id) : [];
        const held = path(c.h).entries.map((e) => e.id);
        assert.deepEqual(held, truth.slice(truth.length - held.length), `seed ${seed} step ${i}: path`);
        checks++;
      }
    }
  }
  // Catch up: deliver everything, connect everyone, page back to the start.
  for (const { c, p } of flying) applyPage(c.h, p);
  const truthHolder: LogHolder = { entries: agent.file, leaf: agent.leaf, childLeaves: new Map(), live: agent.live };
  for (const c of clients) {
    if (!c.up) connect(c);
    while (c.inbox.length) applyLog(c.h, c.inbox.shift()!);
    for (let guard = 0; guard < 10_000; guard++) {
      const p = path(c.h);
      if (!p.missing) break;
      applyPage(c.h, pageFrom(pircd, p.missing, 10) ?? agent.page(p.missing, 10));
    }
    assert.deepEqual(ids(c.h), ids(truthHolder), `seed ${seed}: caught up`);
    assert.deepEqual(c.h.live, agent.live, `seed ${seed}: live`);
  }
  return { checks, entries: agent.file.size };
}

test("log model: every client equals the agent, under everything at once", () => {
  let checks = 0;
  let entries = 0;
  for (let seed = 1; seed <= Number(process.env.SEEDS ?? 300); seed++) {
    const o = run(seed, 3000, 1 + (seed % 40));
    checks += o.checks;
    entries += o.entries;
  }
  console.log(`${Number(process.env.SEEDS ?? 300)} runs of 3000 steps: ${checks} checks, ${entries} entries written`);
});
