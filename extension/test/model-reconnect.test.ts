// An adapter's link coming back (pircd/model.ts): what went to the old link
// is settled, the sessions the new one does not send again ended, a
// snapshot in parts cut short dropped, and a session that comes back
// numbered on from where it ended.
import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { create, fromJson, type JsonValue } from "@bufbuild/protobuf";
import { PiFrameSchema } from "@pirc/protocol/local";
import { ClientFrameSchema, ComputerSchema, SessionCommandSchema } from "@pirc/protocol/v2";

import { ADAPTER_GRACE_MS, ModelHost, type SessionChange } from "../src/pircd/model.ts";

const pi = (j: JsonValue) => fromJson(PiFrameSchema, j);
const snap = (session: string, state: JsonValue, more = false) => pi({ snapshot: { sessionId: session, state, more } });
const link = (instance: string) => ({ instance, send: () => {} });

function host() {
  const changes: SessionChange[] = [];
  const m = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, invalidCode: 4, epoch: "E", onSession: (e) => changes.push(e) });
  return { m, changes };
}

test("a command sent to a link a snapshot took the session from is answered busy, to send again", () => {
  const { m } = host();
  const a1 = link("i");
  const a2 = link("i");
  m.adapterConnected(a1);
  m.adapterFrame(a1, snap("s", { info: { sessionId: "s" }, run: "r1" }));
  let reply = "";
  m.sessionCommand("i", "s", fromJson(SessionCommandSchema, { idempotencyKey: "k", prompt: { text: "hi" } }), { key: new Uint8Array(32), name: "c", done: (r) => (reply = r.$typeName === "pirc.v2alpha1.Rejection" ? `rejected ${r.code}` : r.body.case === "rejection" ? `rejected ${r.body.value.code}` : String(r.body.case)) });
  m.adapterConnected(a2);
  m.adapterFrame(a2, snap("s", { info: { sessionId: "s" }, run: "r2" }));
  assert.equal(reply, "rejected 2");
  m.adapterClosed(a1);
});

test("a session the link that came back does not send again ended while it was down", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { m, changes } = host();
    const a1 = link("i");
    m.adapterConnected(a1);
    m.adapterFrame(a1, snap("kept", { info: { sessionId: "kept" }, run: "r1" }));
    m.adapterFrame(a1, snap("gone", { info: { sessionId: "gone" }, run: "r1" }));
    m.adapterClosed(a1);
    const a2 = link("i");
    m.adapterConnected(a2);
    m.adapterFrame(a2, snap("kept", { info: { sessionId: "kept" }, run: "r2" }));
    mock.timers.tick(ADAPTER_GRACE_MS + 1);
    assert.deepEqual(changes.filter((c) => c.kind === "ended").map((c) => c.session), ["gone"]);
    assert.equal(m.held().length, 1);
  } finally {
    mock.timers.reset();
  }
});

test("a snapshot in parts cut short by the link closing is not merged into the next", () => {
  const { m } = host();
  const a1 = link("i");
  m.adapterConnected(a1);
  m.adapterFrame(a1, snap("s", { info: { sessionId: "s", name: "old" }, items: [{ id: "a", order: "1", user: { text: "a" } }], run: "r1" }, true));
  m.adapterClosed(a1);
  const a2 = link("i");
  m.adapterConnected(a2);
  m.adapterFrame(a2, snap("s", { info: { sessionId: "s", name: "new" }, items: [{ id: "a", order: "1", user: { text: "a" } }, { id: "b", order: "2", user: { text: "b" } }], run: "r2" }));
  const s = m.state("i", "s")!;
  assert.deepEqual([s.info?.name, s.items.map((x) => x.id)], ["new", ["a", "b"]]);
});

test("a session that ended and came back numbers on from where it ended", () => {
  const { m } = host();
  const a1 = link("i");
  m.adapterConnected(a1);
  m.adapterFrame(a1, snap("s", { info: { sessionId: "s" }, run: "r1" }));
  m.adapterFrame(a1, pi({ events: { sessionId: "s", events: [{ item: { id: "x", order: "1", user: { text: "x" } } }, { ended: {} }] } }));
  const seen: bigint[] = [];
  const ch = { state: "ready", client: { signingKey: new Uint8Array(32).fill(1) }, sendV2: (_k: string, f: { body: { case: string; value: { seq?: bigint } } }) => (f.body.case === "snapshot" && seen.push(f.body.value.seq!), true), close: () => {} };
  m.adapterFrame(a1, snap("s", { info: { sessionId: "s" }, run: "r2" }));
  m.clientFrame(ch as never, fromJson(ClientFrameSchema, { hello: { models: [2] } }));
  m.clientFrame(ch as never, fromJson(ClientFrameSchema, { send: { clientSeq: "1", ref: { instance: "i", session: "s" }, subscribe: { from: { epoch: "E", seq: "1" } } } }));
  assert.ok(seen.length === 1 && seen[0]! > 1n, `a snapshot above the old life's seq, got ${seen}`);
});

test("a session ended for another on the same link (/clear, /resume): the old ends, the new one is held", () => {
  const { m, changes } = host();
  const a = link("i");
  m.adapterConnected(a);
  m.adapterFrame(a, snap("s1", { info: { sessionId: "s1" }, run: "r1" }));
  m.adapterFrame(a, pi({ events: { sessionId: "s1", events: [{ ended: { reason: 2, replacedBy: "s2" } }] } }));
  m.adapterFrame(a, snap("s2", { info: { sessionId: "s2", replaces: "s1" }, run: "r1" }));
  assert.deepEqual(changes.map((c) => `${c.kind} ${c.session}${c.kind === "ended" ? ` ${c.reason} ${c.replacedBy}` : ""}`), ["new s1", "events s1", "ended s1 2 s2", "new s2"]);
  assert.deepEqual(m.held().map((h) => h.session), ["s2"]);
  m.adapterFrame(a, pi({ events: { sessionId: "s2", events: [{ item: { id: "u1", order: "1", user: { text: "hi" } } }] } }));
  assert.equal(m.state("i", "s2")!.items.length, 1);
  assert.equal(m.state("i", "s1"), undefined);
});

test("an event of a later minor than the client's: the session whole (reason 6), at most every five seconds, the events between waiting", async () => {
  const { ITEM_MINOR, NEWER, NEWER_MS } = await import("../src/pircd/model.ts");
  mock.timers.enable({ apis: ["setTimeout"] });
  ITEM_MINOR.plan = 9;
  try {
    let now = 1_000_000;
    const m = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, invalidCode: 4, epoch: "E", now: () => now });
    const a = link("i");
    m.adapterConnected(a);
    m.adapterFrame(a, snap("s", { info: { sessionId: "s" }, run: "r1" }));
    const got: string[] = [];
    const ch = { state: "ready", client: { signingKey: new Uint8Array(32).fill(1) }, sendV2: (_k: string, f: { body: { case: string; value: { reason?: number; events?: unknown[] } } }) => (got.push(f.body.case === "snapshot" ? `snapshot ${f.body.value.reason}` : f.body.case === "changes" ? `changes ${f.body.value.events!.length}` : f.body.case), true), close: () => {} };
    m.clientFrame(ch as never, fromJson(ClientFrameSchema, { hello: { models: [2], minor: 3 } }));
    m.clientFrame(ch as never, fromJson(ClientFrameSchema, { send: { clientSeq: "1", ref: { instance: "i", session: "s" }, subscribe: {} } }));
    got.length = 0;
    const ev = (j: JsonValue) => m.adapterFrame(a, pi({ events: { sessionId: "s", events: [j] } }));
    ev({ item: { id: "u1", order: "1", user: { text: "hi" } } });
    ev({ item: { id: "p1", order: "2", plan: { planId: "x" } } });
    ev({ item: { id: "u2", order: "3", user: { text: "again" } } });
    ev({ item: { id: "p2", order: "4", plan: { planId: "y" } } });
    assert.deepEqual(got.filter((x) => x !== "entry"), ["changes 1", `snapshot ${NEWER}`, "changes 1"], "the second newer one waits");
    ev({ item: { id: "u4", order: "6", user: { text: "waits too" } } });
    assert.equal(got.filter((x) => x !== "entry").length, 3);
    now += NEWER_MS;
    mock.timers.tick(NEWER_MS);
    assert.deepEqual(got.filter((x) => x !== "entry"), ["changes 1", `snapshot ${NEWER}`, "changes 1", `snapshot ${NEWER}`], "one snapshot covers what waited");
    ev({ item: { id: "u3", order: "5", user: { text: "known" } } });
    assert.equal(got.filter((x) => x !== "entry").at(-1), "changes 1");
  } finally {
    delete ITEM_MINOR.plan;
    mock.timers.reset();
  }
});

test("snapshots in parts are each link's: one link's parts never join another's", () => {
  const { m } = host();
  const a = link("i");
  const b = link("i");
  m.adapterConnected(a);
  m.adapterFrame(a, snap("s", { info: { sessionId: "s", name: "A" }, run: "r1", items: [{ id: "a1", order: "1", user: { text: "x" } }] }, true));
  // B connects while A is between parts: A's parts go on.
  m.adapterConnected(b);
  m.adapterFrame(a, snap("s", { items: [{ id: "a2", order: "2", user: { text: "y" } }] }));
  assert.deepEqual(m.held().find((h) => h.session === "s")!.state.items.map((x) => x.id), ["a1", "a2"]);
  // A starts another, dies part way; B sends the session whole: B's alone.
  m.adapterFrame(a, snap("t", { info: { sessionId: "t", name: "A" }, run: "r1", items: [{ id: "x1", order: "1", user: { text: "x" } }] }, true));
  m.adapterClosed(a);
  m.adapterFrame(b, snap("t", { info: { sessionId: "t", name: "B" }, run: "rB", items: [{ id: "b1", order: "1", user: { text: "b" } }] }));
  const t = m.held().find((h) => h.session === "t")!;
  assert.deepEqual([t.state.info?.name, t.state.items.map((x) => x.id)], ["B", ["b1"]]);
});

test("a session another link is part way through sending whole stays past the closed link's grace", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { m, changes } = host();
    const a = link("i");
    const b = link("i");
    m.adapterConnected(a);
    m.adapterFrame(a, snap("s", { info: { sessionId: "s" }, run: "r1" }));
    m.adapterConnected(b);
    mock.timers.tick(ADAPTER_GRACE_MS + 10);
    m.adapterFrame(b, snap("s", { info: { sessionId: "s" }, run: "r2" }, true));
    m.adapterClosed(a);
    mock.timers.tick(ADAPTER_GRACE_MS + 10);
    m.adapterFrame(b, snap("s", { items: [] }));
    assert.ok(!changes.some((c) => c.kind === "ended"));
  } finally {
    mock.timers.reset();
  }
});

test("a reload: what was in flight with the closed link is answered busy, and today's history asked in the gap at once", async () => {
  const { m } = host();
  const a = link("i");
  m.adapterConnected(a);
  m.adapterFrame(a, snap("s", { info: { sessionId: "s" }, run: "r1" }));
  let reply = "";
  m.sessionCommand("i", "s", fromJson(SessionCommandSchema, { idempotencyKey: "k", prompt: { text: "hi" } }), { key: new Uint8Array(32), name: "c", done: (r) => (reply = r.$typeName === "pirc.v2alpha1.Rejection" ? `rejected ${r.code}` : r.body.case === "rejection" ? `rejected ${r.body.value.code}` : String(r.body.case)) });
  m.adapterClosed(a);
  assert.equal(reply, "rejected 2");
  const at = Date.now();
  assert.equal(await m.older("i", "s", 100n, 10), undefined);
  assert.ok(Date.now() - at < 500);
});
