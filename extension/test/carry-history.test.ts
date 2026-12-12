// Today's history of a session pircd's copy holds only the latest of
// (pircd/carry.ts, modelHistory): the path paged from the adapter, each
// page right whenever it comes, so whatever happens meanwhile the history
// is the conversation's path when it goes.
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
type E = { id: string; parent: string } & { [k: string]: JsonValue };
const user = (n: number, parent: string): E => ({ id: `u${n}`, parent, user: { text: `m${n}` } });

// A session of 1,200 prompts, then a tool call (pircd holding the latest);
// `during` runs as each page is asked for. The adapter answers pages from
// every entry it wrote (`log`).
async function history(during: (frame: (j: JsonValue) => void, log: Map<string, E>, round: number) => void): Promise<string[]> {
  const c = new Carry({ accountDir: "/nonexistent", instanceId: "pircd", computerName: "x", log: () => {}, ended: () => {} });
  const sent: { case: string; value: { id: bigint; upto: string; limit: number }; answered?: boolean }[] = [];
  const internals = c as unknown as { mode: number; hosted: unknown; request: (i: string, s: string, k: Uint8Array, m: SessionMessage, d: (m: SessionMessage) => void) => void };
  internals.mode = 1;
  internals.hosted = { broadcast() {}, announce: () => true, end() {}, maxPayloadBytes: 1 << 20 };
  const a = { instance: "i", send: (k: unknown) => void sent.push(k as (typeof sent)[0]) };
  const log = new Map<string, E>();
  const frame = (j: JsonValue) => {
    const f = j as { events?: { events: { appended?: { entries: E[] } }[] }; snapshot?: { state: { entries?: E[] } } };
    for (const e of f.events?.events ?? []) for (const x of e.appended?.entries ?? []) log.set(x.id, x);
    for (const x of f.snapshot?.state.entries ?? []) log.set(x.id, x);
    c.model.adapterFrame(a, pi(j));
  };
  c.model.adapterConnected(a);
  frame({ snapshot: { sessionId: "s", state: { info: { sessionId: "s" } } } });
  let last = "";
  for (let b = 0; b < 12; b++) {
    const entries: E[] = [];
    for (let k = 1; k <= 100; k++) {
      const e = user(b * 100 + k, last);
      last = e.id;
      entries.push(e);
    }
    frame({ events: { sessionId: "s", events: [{ appended: { entries } }] } });
  }
  frame({ events: { sessionId: "s", events: [{ appended: { entries: [{ id: "tool", parent: "u1200", call: { name: "bash", input: "{}" } }] } }] } });
  let reply: SessionMessage | undefined;
  internals.request("i", "s", new Uint8Array(32).fill(9), fromJson(SessionMessageSchema, { historyRequest: { requestId: "h", limit: 0 } }), (m) => (reply = m));
  let round = 0;
  for (let i = 0; i < 60 && !reply; i++) {
    await tick();
    const q = sent.filter((k) => k.case === "historyRequest").at(-1);
    if (!q || q.answered) continue;
    q.answered = true;
    during(frame, log, round++);
    const entries: E[] = [];
    for (let id = q.value.upto; id && entries.length < q.value.limit; id = log.get(id)?.parent ?? "") if (log.has(id)) entries.unshift(log.get(id)!);
    frame({ historyPage: { id: String(q.value.id), page: { upto: q.value.upto, entries, more: !!entries[0]?.parent } } });
  }
  await tick();
  assert.ok(reply?.body.case === "history");
  return reply.body.value.items.map((i) => i.entryId);
}

const ev = (frame: (j: JsonValue) => void, ...events: JsonValue[]) => frame({ events: { sessionId: "s", events } });

test("the whole path, paged from the adapter", async () => {
  const entries = await history(() => {});
  assert.equal(entries.length, 1201);
  assert.deepEqual([entries[0], entries.at(-1)], ["u1", "tool"]);
});

test("a tool that ends while the history is paged comes with its result", async () => {
  const entries = await history((frame, _log, round) => round === 0 && ev(frame, { appended: { entries: [{ id: "tool-r", parent: "tool", result: { callId: "tool", status: 3, output: "done" } }] } }));
  assert.deepEqual(entries.slice(-2), ["tool", "tool-r"]);
  assert.equal(entries.length, 1202);
});

test("a rewind while the history is paged leaves out what it took back", async () => {
  const entries = await history((frame, _log, round) => round === 0 && ev(frame, { moved: { leaf: "u1150" } }));
  assert.equal(entries.at(-1), "u1150");
  assert.equal(entries.length, 1150);
});

test("a second rewind, to an entry pircd no longer holds, is heeded too", async () => {
  const entries = await history((frame, _log, round) => {
    if (round === 0) ev(frame, { moved: { leaf: "u500" } });
    if (round === 1) ev(frame, { moved: { leaf: "u200" } });
  });
  assert.equal(entries.at(-1), "u200");
  assert.equal(entries.length, 200);
});

test("a move to another branch while the history is paged gives that branch alone", async () => {
  const entries = await history((frame, _log, round) => round === 0 && ev(frame, { appended: { entries: [{ id: "b1", parent: "", user: { text: "b" } }, { id: "b2", parent: "b1", user: { text: "c" } }] } }));
  assert.deepEqual(entries, ["b1", "b2"]);
});

test("entries added while the history is paged come at its end", async () => {
  const entries = await history((frame, _log, round) => round === 0 && ev(frame, { appended: { entries: [{ id: "u1201", parent: "tool", user: { text: "more" } }] } }));
  assert.equal(entries.at(-1), "u1201");
  assert.equal(entries.length, 1202);
});

test("the adapter sending the session whole while the history is paged gives its path", async () => {
  const entries = await history((frame, _log, round) => round === 0 && frame({ snapshot: { sessionId: "s", state: { info: { sessionId: "s" }, entries: [{ id: "k1", parent: "u1000", compacted: { summary: "s" } }], leaf: "k1" } } }));
  assert.equal(entries.at(-1), "k1");
  assert.equal(entries.length, 1001);
});
