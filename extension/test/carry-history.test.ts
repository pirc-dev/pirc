// Today's history of a session pircd's copy holds only the latest of
// (pircd/carry.ts, modelHistory): paged from the adapter, it shows each
// item as it is when the history goes, and nothing a rewind removed.
import { fromJson, type JsonValue } from "@bufbuild/protobuf";
import { SessionMessageSchema, type SessionMessage } from "@pirc/protocol";
import { PiFrameSchema } from "@pirc/protocol/local";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Carry } from "../src/pircd/carry.ts";

const pi = (j: JsonValue) => fromJson(PiFrameSchema, j);
const tick = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};
const user = (n: number) => ({ id: `u${n}`, order: String(n), user: { text: `m${n}` } });

// A session of 1,200 items and a running tool (or what `setup` makes),
// pircd holding its latest; `during` runs as each page is fetched, the
// adapter's pages made by `older`.
async function history(during: (frame: (j: JsonValue) => void, last: number, round: number) => void, o: { setup?: (frame: (j: JsonValue) => void) => number; older?: (order: number) => JsonValue } = {}): Promise<{ entries: string[] }> {
  const c = new Carry({ accountDir: "/nonexistent", instanceId: "pircd", computerName: "x", log: () => {}, ended: () => {} });
  const sent: { case: string; value: { id: bigint; beforeOrder: bigint; limit: number }; answered?: boolean }[] = [];
  const internals = c as unknown as { mode: number; hosted: unknown; request: (i: string, s: string, k: Uint8Array, m: SessionMessage, d: (m: SessionMessage) => void) => void };
  internals.mode = 1;
  internals.hosted = { broadcast() {}, announce: () => true, end() {}, maxPayloadBytes: 1 << 20 };
  const a = { instance: "i", send: (k: unknown) => void sent.push(k as (typeof sent)[0]) };
  const frame = (j: JsonValue) => c.model.adapterFrame(a, pi(j));
  c.model.adapterConnected(a);
  frame({ snapshot: { sessionId: "s", state: { info: { sessionId: "s" }, run: "r1" } } });
  let n = 0;
  if (o.setup) n = o.setup(frame);
  else {
    for (let b = 0; b < 12; b++) frame({ events: { sessionId: "s", events: Array.from({ length: 100 }, () => ({ item: user(++n) })) } });
    frame({ events: { sessionId: "s", events: [{ item: { id: "tool", order: String(++n), tool: { name: "bash", input: "{}", status: 2 } } }] } });
  }
  let reply: SessionMessage | undefined;
  internals.request("i", "s", new Uint8Array(32).fill(9), fromJson(SessionMessageSchema, { historyRequest: { requestId: "h", limit: 0 } }), (m) => (reply = m));
  let round = 0;
  for (let i = 0; i < 60 && !reply; i++) {
    await tick();
    const q = sent.filter((k) => k.case === "historyRequest").at(-1);
    if (!q || q.answered) continue;
    q.answered = true;
    during(frame, n, round++);
    const before = Number(q.value.beforeOrder);
    const from = Math.max(1, before - q.value.limit);
    const items = [];
    for (let i = from; i < before; i++) items.push(o.older ? o.older(i) : user(i));
    frame({ historyPage: { id: String(q.value.id), run: "r1", moreBefore: from > 1, items } });
  }
  await tick();
  assert.ok(reply?.body.case === "history");
  return { entries: reply.body.value.items.map((i) => i.entryId) };
}

test("a tool that ends while the history is paged comes ended", async () => {
  const { entries } = await history((frame, last, round) => round === 0 && frame({ events: { sessionId: "s", events: [{ item: { id: "tool", order: String(last), tool: { name: "bash", input: "{}", status: 3, output: "done" } } }] } }));
  assert.deepEqual(entries.filter((e) => e.startsWith("tool")), ["tool", "tool:result"]);
  assert.equal(entries.length, 1202);
});

test("a rewind while the history is paged leaves out what it removed", async () => {
  const { entries } = await history((frame, _last, round) => round === 0 && frame({ events: { sessionId: "s", events: [{ truncate: { afterOrder: "1150" } }] } }));
  assert.ok(!entries.includes("tool"));
  assert.ok(!entries.includes("u1151"));
  assert.ok(entries.includes("u1150"));
  assert.equal(entries.length, 1150);
});

test("a move to another branch while the history is paged gives that branch alone", async () => {
  const { entries } = await history((frame, _last, round) => round === 0 && frame({ events: { sessionId: "s", events: [{ replace: { items: [{ id: "b1", order: "1", user: { text: "b" } }, { id: "b2", order: "2", user: { text: "c" } }] } }] } }));
  assert.deepEqual(entries, ["b1", "b2"]);
});

test("a move to a branch written later gives that branch alone", async () => {
  const { entries } = await history((frame, _last, round) => round === 0 && frame({ events: { sessionId: "s", events: [{ replace: { items: [{ id: "b1", order: "2001", user: { text: "b" } }, { id: "b2", order: "2002", user: { text: "c" } }] } }] } }));
  assert.deepEqual(entries, ["b1", "b2"]);
});

test("a second rewind while the history is paged, the first having left pircd nothing, is heeded too", async () => {
  const { entries } = await history((frame, _last, round) => {
    if (round === 0) frame({ events: { sessionId: "s", events: [{ truncate: { afterOrder: "500" } }] } });
    if (round === 2) frame({ events: { sessionId: "s", events: [{ truncate: { afterOrder: "200" } }] } });
  });
  assert.ok(entries.includes("u200"));
  assert.ok(!entries.includes("u201") && !entries.includes("u500"));
  assert.equal(entries.length, 200);
});

test("a running tool pircd kept past its caps, ended and cut away while the history is paged, comes ended", async () => {
  const tool = (status: number) => ({ id: "tool", order: "100", tool: { name: "bash", input: "{}", status, ...(status === 3 ? { output: "done" } : {}) } });
  const { entries } = await history((frame, _last, round) => round === 0 && frame({ events: { sessionId: "s", events: [{ item: tool(3) }] } }), {
    setup: (frame) => {
      for (let b = 0; b < 12; b++) frame({ events: { sessionId: "s", events: Array.from({ length: 100 }, (_, k) => ({ item: b * 100 + k + 1 === 100 ? tool(2) : user(b * 100 + k + 1) })) } });
      return 1200;
    },
    older: (i) => (i === 100 ? tool(3) : user(i)),
  });
  assert.deepEqual(entries.filter((e) => e.startsWith("tool")), ["tool", "tool:result"]);
  assert.equal(entries.length, 1201);
});

test("items added while the history is paged come at its end", async () => {
  const { entries } = await history((frame, last, round) => round === 0 && frame({ events: { sessionId: "s", events: [{ item: user(last + 1) }] } }));
  assert.equal(entries.at(-1), "u1202");
  assert.equal(entries.length, 1202);
});

test("a new run while the history is paged gives the new run's items", async () => {
  const { entries } = await history((frame, _last, round) => round === 0 && frame({ snapshot: { sessionId: "s", state: { info: { sessionId: "s" }, run: "r2", items: [{ id: "n1", order: "5", user: { text: "n" } }] } } }));
  assert.deepEqual(entries, ["n1"]);
});

test("the adapter sending the session whole while the history is paged, same run, gives what it sent", async () => {
  const { entries } = await history((frame, _last, round) => round === 0 && frame({ snapshot: { sessionId: "s", state: { info: { sessionId: "s" }, run: "r1", items: [{ id: "k1", order: "2000", compacted: { summary: "s" } }] } } }), {
    setup: (frame) => {
      for (let b = 0; b < 12; b++) frame({ events: { sessionId: "s", events: Array.from({ length: 100 }, (_, k) => ({ item: user(b * 100 + k + 1) })) } });
      return 1200;
    },
  });
  assert.deepEqual(entries, ["k1"]);
});
