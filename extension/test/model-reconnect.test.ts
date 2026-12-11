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

test("a command sent to a link replaced before it closed is answered, gone", () => {
  const { m } = host();
  const a1 = link("i");
  const a2 = link("i");
  m.adapterConnected(a1);
  m.adapterFrame(a1, snap("s", { info: { sessionId: "s" }, run: "r1" }));
  let reply = "";
  m.sessionCommand("i", "s", fromJson(SessionCommandSchema, { idempotencyKey: "k", prompt: { text: "hi" } }), { key: new Uint8Array(32), name: "c", done: (r) => (reply = r.$typeName === "pirc.v2alpha1.Rejection" ? `rejected ${r.code}` : r.body.case === "rejection" ? `rejected ${r.body.value.code}` : String(r.body.case)) });
  m.adapterConnected(a2);
  m.adapterFrame(a2, snap("s", { info: { sessionId: "s" }, run: "r2" }));
  m.adapterClosed(a1);
  assert.equal(reply, "rejected 4");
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
