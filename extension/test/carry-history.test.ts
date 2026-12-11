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

// A session of 1,200 items and a running tool, pircd holding its latest;
// `during` runs while the first page is fetched.
async function history(during: (frame: (j: JsonValue) => void, last: number) => void): Promise<{ entries: string[] }> {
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
  for (let b = 0; b < 12; b++) frame({ events: { sessionId: "s", events: Array.from({ length: 100 }, () => ({ item: user(++n) })) } });
  frame({ events: { sessionId: "s", events: [{ item: { id: "tool", order: String(++n), tool: { name: "bash", input: "{}", status: 2 } } }] } });
  let reply: SessionMessage | undefined;
  internals.request("i", "s", new Uint8Array(32).fill(9), fromJson(SessionMessageSchema, { historyRequest: { requestId: "h", limit: 0 } }), (m) => (reply = m));
  let first = true;
  for (let round = 0; round < 40 && !reply; round++) {
    await tick();
    const q = sent.filter((k) => k.case === "historyRequest").at(-1);
    if (!q || q.answered) continue;
    q.answered = true;
    if (first) during(frame, n);
    first = false;
    const before = Number(q.value.beforeOrder);
    const from = Math.max(1, before - q.value.limit);
    const items = [];
    for (let i = from; i < before; i++) items.push(user(i));
    frame({ historyPage: { id: String(q.value.id), run: "r1", moreBefore: from > 1, items } });
  }
  await tick();
  assert.ok(reply?.body.case === "history");
  return { entries: reply.body.value.items.map((i) => i.entryId) };
}

test("a tool that ends while the history is paged comes ended", async () => {
  const { entries } = await history((frame, last) => frame({ events: { sessionId: "s", events: [{ item: { id: "tool", order: String(last), tool: { name: "bash", input: "{}", status: 3, output: "done" } } }] } }));
  assert.deepEqual(entries.filter((e) => e.startsWith("tool")), ["tool", "tool:result"]);
  assert.equal(entries.length, 1202);
});

test("a rewind while the history is paged leaves out what it removed", async () => {
  const { entries } = await history((frame) => frame({ events: { sessionId: "s", events: [{ truncate: { afterOrder: "1150" } }] } }));
  assert.ok(!entries.includes("tool"));
  assert.ok(!entries.includes("u1151"));
  assert.ok(entries.includes("u1150"));
  assert.equal(entries.length, 1150);
});

test("a move to another branch while the history is paged gives that branch alone", async () => {
  const { entries } = await history((frame) => frame({ events: { sessionId: "s", events: [{ replace: { items: [{ id: "b1", order: "1", user: { text: "b" } }, { id: "b2", order: "2", user: { text: "c" } }] } }] } }));
  assert.deepEqual(entries, ["b1", "b2"]);
});
