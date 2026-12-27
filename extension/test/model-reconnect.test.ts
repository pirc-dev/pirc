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
  m.adapterFrame(a1, snap("s", { info: { sessionId: "s" } }));
  let reply = "";
  m.sessionCommand("i", "s", fromJson(SessionCommandSchema, { idempotencyKey: "k", prompt: { text: "hi" } }), { key: new Uint8Array(32), name: "c", done: (r) => (reply = r.$typeName === "pirc.v2alpha1.Rejection" ? `rejected ${r.code}` : r.body.case === "rejection" ? `rejected ${r.body.value.code}` : String(r.body.case)) });
  m.adapterConnected(a2);
  m.adapterFrame(a2, snap("s", { info: { sessionId: "s" } }));
  assert.equal(reply, "rejected 2");
  m.adapterClosed(a1);
});

test("a session the link that came back does not send again ended while it was down", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { m, changes } = host();
    const a1 = link("i");
    m.adapterConnected(a1);
    m.adapterFrame(a1, snap("kept", { info: { sessionId: "kept" } }));
    m.adapterFrame(a1, snap("gone", { info: { sessionId: "gone" } }));
    m.adapterClosed(a1);
    const a2 = link("i");
    m.adapterConnected(a2);
    m.adapterFrame(a2, snap("kept", { info: { sessionId: "kept" } }));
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
  m.adapterFrame(a1, snap("s", { info: { sessionId: "s", name: "old" }, entries: [{ id: "a", user: { text: "a" } }], leaf: "a" }, true));
  m.adapterClosed(a1);
  const a2 = link("i");
  m.adapterConnected(a2);
  m.adapterFrame(a2, snap("s", { info: { sessionId: "s", name: "new" }, entries: [{ id: "a", user: { text: "a" } }, { id: "b", parent: "a", user: { text: "b" } }], leaf: "b" }));
  const s = m.state("i", "s")!;
  assert.deepEqual([s.info?.name, s.entries.map((x) => x.id)], ["new", ["a", "b"]]);
});

test("a session that ended and came back numbers on from where it ended", () => {
  const { m } = host();
  const a1 = link("i");
  m.adapterConnected(a1);
  m.adapterFrame(a1, snap("s", { info: { sessionId: "s" } }));
  m.adapterFrame(a1, pi({ events: { sessionId: "s", events: [{ appended: { entries: [{ id: "x", user: { text: "x" } }] } }, { ended: {} }] } }));
  const seen: bigint[] = [];
  const ch = { state: "ready", client: { signingKey: new Uint8Array(32).fill(1) }, sendV2: (_k: string, f: { body: { case: string; value: { seq?: bigint } } }) => (f.body.case === "snapshot" && seen.push(f.body.value.seq!), true), close: () => {} };
  m.adapterFrame(a1, snap("s", { info: { sessionId: "s" } }));
  m.clientFrame(ch as never, fromJson(ClientFrameSchema, { hello: { models: [2] } }));
  m.clientFrame(ch as never, fromJson(ClientFrameSchema, { send: { clientSeq: "1", ref: { instance: "i", session: "s" }, subscribe: { from: { epoch: "E", seq: "1" } } } }));
  assert.ok(seen.length === 1 && seen[0]! > 1n, `a snapshot above the old life's seq, got ${seen}`);
});

test("a session ended for another on the same link (/clear, /resume): the old ends, the new one is held", () => {
  const { m, changes } = host();
  const a = link("i");
  m.adapterConnected(a);
  m.adapterFrame(a, snap("s1", { info: { sessionId: "s1" } }));
  m.adapterFrame(a, pi({ events: { sessionId: "s1", events: [{ ended: { reason: 2, replacedBy: "s2" } }] } }));
  m.adapterFrame(a, snap("s2", { info: { sessionId: "s2", replaces: "s1" } }));
  assert.deepEqual(changes.map((c) => `${c.kind} ${c.session}${c.kind === "ended" ? ` ${c.reason} ${c.replacedBy}` : ""}`), ["new s1", "events s1", "ended s1 2 s2", "new s2"]);
  assert.deepEqual(m.held().map((h) => h.session), ["s2"]);
  m.adapterFrame(a, pi({ events: { sessionId: "s2", events: [{ appended: { entries: [{ id: "u1", user: { text: "hi" } }] } }] } }));
  assert.equal(m.state("i", "s2")!.entries.length, 1);
  assert.equal(m.state("i", "s1"), undefined);
});

test("an event of a later minor than the client's: the session whole (reason 6), at most every five seconds, the events between waiting", async () => {
  const { ENTRY_MINOR, NEWER, NEWER_MS } = await import("../src/pircd/model.ts");
  mock.timers.enable({ apis: ["setTimeout"] });
  ENTRY_MINOR.compacted = 9;
  try {
    let now = 1_000_000;
    const m = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, invalidCode: 4, epoch: "E", now: () => now });
    const a = link("i");
    m.adapterConnected(a);
    m.adapterFrame(a, snap("s", { info: { sessionId: "s" } }));
    const got: string[] = [];
    const ch = { state: "ready", client: { signingKey: new Uint8Array(32).fill(1) }, sendV2: (_k: string, f: { body: { case: string; value: { reason?: number; events?: unknown[] } } }) => (got.push(f.body.case === "snapshot" ? `snapshot ${f.body.value.reason}` : f.body.case === "changes" ? `changes ${f.body.value.events!.length}` : f.body.case), true), close: () => {} };
    m.clientFrame(ch as never, fromJson(ClientFrameSchema, { hello: { models: [2], minor: 3 } }));
    m.clientFrame(ch as never, fromJson(ClientFrameSchema, { send: { clientSeq: "1", ref: { instance: "i", session: "s" }, subscribe: {} } }));
    got.length = 0;
    const ev = (j: JsonValue) => m.adapterFrame(a, pi({ events: { sessionId: "s", events: [j] } }));
    ev({ appended: { entries: [{ id: "u1", user: { text: "hi" } }] } });
    ev({ appended: { entries: [{ id: "p1", compacted: { summary: "s" } }] } });
    ev({ appended: { entries: [{ id: "u2", user: { text: "again" } }] } });
    ev({ appended: { entries: [{ id: "p2", compacted: { summary: "s" } }] } });
    assert.deepEqual(got.filter((x) => x !== "entry"), ["changes 1", `snapshot ${NEWER}`, "changes 1"], "the second newer one waits");
    ev({ appended: { entries: [{ id: "u4", user: { text: "waits too" } }] } });
    assert.equal(got.filter((x) => x !== "entry").length, 3);
    now += NEWER_MS;
    mock.timers.tick(NEWER_MS);
    assert.deepEqual(got.filter((x) => x !== "entry"), ["changes 1", `snapshot ${NEWER}`, "changes 1", `snapshot ${NEWER}`], "one snapshot covers what waited");
    ev({ appended: { entries: [{ id: "u3", user: { text: "known" } }] } });
    assert.equal(got.filter((x) => x !== "entry").at(-1), "changes 1");
  } finally {
    delete ENTRY_MINOR.compacted;
    mock.timers.reset();
  }
});

test("snapshots in parts are each link's: one link's parts never join another's", () => {
  const { m } = host();
  const a = link("i");
  const b = link("i");
  m.adapterConnected(a);
  m.adapterFrame(a, snap("s", { info: { sessionId: "s", name: "A" }, entries: [{ id: "a1", user: { text: "x" } }], leaf: "a2" }, true));
  // B connects while A is between parts: A's parts go on.
  m.adapterConnected(b);
  m.adapterFrame(a, snap("s", { entries: [{ id: "a2", parent: "a1", user: { text: "y" } }] }));
  assert.deepEqual(m.held().find((h) => h.session === "s")!.state.entries.map((x) => x.id), ["a1", "a2"]);
  // A starts another, dies part way; B sends the session whole: B's alone.
  m.adapterFrame(a, snap("t", { info: { sessionId: "t", name: "A" }, entries: [{ id: "x1", user: { text: "x" } }] }, true));
  m.adapterClosed(a);
  m.adapterFrame(b, snap("t", { info: { sessionId: "t", name: "B" }, entries: [{ id: "b1", user: { text: "b" } }], leaf: "b1" }));
  const t = m.held().find((h) => h.session === "t")!;
  assert.deepEqual([t.state.info?.name, t.state.entries.map((x) => x.id)], ["B", ["b1"]]);
});

test("a session another link is part way through sending whole stays past the closed link's grace", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { m, changes } = host();
    const a = link("i");
    const b = link("i");
    m.adapterConnected(a);
    m.adapterFrame(a, snap("s", { info: { sessionId: "s" } }));
    m.adapterConnected(b);
    mock.timers.tick(ADAPTER_GRACE_MS + 10);
    m.adapterFrame(b, snap("s", { info: { sessionId: "s" } }, true));
    m.adapterClosed(a);
    mock.timers.tick(ADAPTER_GRACE_MS + 10);
    m.adapterFrame(b, snap("s", { entries: [] }));
    assert.ok(!changes.some((c) => c.kind === "ended"));
  } finally {
    mock.timers.reset();
  }
});

test("a reload: what was in flight with the closed link is answered busy, and today's history asked in the gap at once", async () => {
  const { m } = host();
  const a = link("i");
  m.adapterConnected(a);
  m.adapterFrame(a, snap("s", { info: { sessionId: "s" } }));
  let reply = "";
  m.sessionCommand("i", "s", fromJson(SessionCommandSchema, { idempotencyKey: "k", prompt: { text: "hi" } }), { key: new Uint8Array(32), name: "c", done: (r) => (reply = r.$typeName === "pirc.v2alpha1.Rejection" ? `rejected ${r.code}` : r.body.case === "rejection" ? `rejected ${r.body.value.code}` : String(r.body.case)) });
  m.adapterClosed(a);
  assert.equal(reply, "rejected 2");
  const at = Date.now();
  assert.equal(await m.older("i", "s", "x", 10), undefined);
  assert.ok(Date.now() - at < 500);
});

test("a client's command key is its session's own: the same key in another session runs there", () => {
  const { m } = host();
  const sent: string[] = [];
  const a = { instance: "i", send: (k: { case: string; value: { sessionId?: string } }) => void (k.case === "command" && sent.push(k.value.sessionId ?? "")) };
  m.adapterConnected(a as never);
  m.adapterFrame(a as never, snap("s1", { info: { sessionId: "s1" } }));
  m.adapterFrame(a as never, snap("s2", { info: { sessionId: "s2" } }));
  const from = { key: new Uint8Array(32), name: "c", done: () => {} };
  m.sessionCommand("i", "s1", fromJson(SessionCommandSchema, { idempotencyKey: "v1:p8", prompt: { text: "one" } }), from);
  m.sessionCommand("i", "s2", fromJson(SessionCommandSchema, { idempotencyKey: "v1:p8", prompt: { text: "two" } }), from);
  assert.deepEqual(sent, ["s1", "s2"]);
});

test("the command that put another session in its place is still answered, from the agent", () => {
  const { m } = host();
  const ids: bigint[] = [];
  const a = { instance: "i", send: (k: { case: string; value: { id?: bigint } }) => void (k.case === "command" && ids.push(k.value.id!)) };
  m.adapterConnected(a as never);
  m.adapterFrame(a as never, snap("s1", { info: { sessionId: "s1" } }));
  let reply = "";
  m.sessionCommand("i", "s1", fromJson(SessionCommandSchema, { idempotencyKey: "k", action: { id: "clear" } }), { key: new Uint8Array(32), name: "c", done: (r) => (reply = r.$typeName === "pirc.v2alpha1.Rejection" ? `rejected ${r.code}` : String(r.body.case)) });
  m.adapterFrame(a as never, pi({ events: { sessionId: "s1", events: [{ ended: { reason: 2, replacedBy: "s2" } }] } }));
  assert.equal(reply, "", "not refused as the session ends");
  m.adapterFrame(a as never, pi({ commandReply: { id: String(ids[0]) } }));
  assert.equal(reply, "accepted");
});

test("a client before minor 6, which drops Accepted.text, is offered /session, /export and /copy at the computer; a later one as actions", async () => {
  const { TEXT_MINOR } = await import("../src/pircd/model.ts");
  const m = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, invalidCode: 4, epoch: "E" });
  const a = link("i");
  m.adapterConnected(a);
  const commands: JsonValue[] = [
    { name: "session", kind: 1, action: "pi/session" },
    { name: "export", kind: 1, action: "pi/export", argumentHint: "<path>" },
    { name: "copy", kind: 1, action: "copy" },
    { name: "compact", kind: 1, action: "compact" },
  ];
  m.adapterFrame(a, snap("s", { info: { sessionId: "s" }, commands: { commands } }));
  const client = (n: number, minor: number) => {
    const got: { case: string; value: any }[] = [];
    const ch = { state: "ready", client: { signingKey: new Uint8Array(32).fill(n) }, sendV2: (_k: string, f: { body: { case: string; value: unknown } }) => (got.push(f.body as never), true), close: () => {} };
    m.clientFrame(ch as never, fromJson(ClientFrameSchema, { hello: { models: [2], minor } }));
    m.clientFrame(ch as never, fromJson(ClientFrameSchema, { send: { clientSeq: "1", ref: { instance: "i", session: "s" }, subscribe: {} } }));
    const offered = () => {
      const last = got.filter((f) => f.case === "snapshot" || (f.case === "changes" && f.value.events.some((e: any) => e.body.case === "commands"))).at(-1)!;
      const list = last.case === "snapshot" ? last.value.state.commands.commands : last.value.events.find((e: any) => e.body.case === "commands").body.value.commands;
      return Object.fromEntries(list.map((c: any) => [c.name, c.atComputer ? "at computer" : c.action]));
    };
    return offered;
  };
  const old = client(1, TEXT_MINOR - 1);
  const now = client(2, TEXT_MINOR);
  const before = { session: "at computer", export: "at computer", copy: "at computer", compact: "compact" };
  const after = { session: "pi/session", export: "pi/export", copy: "copy", compact: "compact" };
  assert.deepEqual(old(), before);
  assert.deepEqual(now(), after);
  // A change of the list, as an event: the same for each.
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ commands: { commands: [...commands, { name: "mine", kind: 2 }] } }] } }));
  assert.deepEqual(old(), { ...before, mine: "" });
  assert.deepEqual(now(), { ...after, mine: "" });
  // What pircd holds is the adapter's, unchanged.
  assert.equal(m.state("i", "s")!.commands!.commands[0]!.action, "pi/session");
});

test("a client before minor 7 is not sent a child that ended: it hears that it went; a later one keeps it, with how it ended", async () => {
  const { ENDED_MINOR } = await import("../src/pircd/model.ts");
  const m = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, invalidCode: 4, epoch: "E" });
  const a = link("i");
  m.adapterConnected(a);
  const running = { id: "c1", kind: 1, title: "scout", state: { status: 2 }, canStop: true, canMessage: true };
  const ended = { id: "c0", kind: 1, title: "older", state: { status: 1, stopReason: 1 }, endedAt: "5" };
  m.adapterFrame(a, snap("s", { info: { sessionId: "s" }, children: [ended, running] }));
  const client = (n: number, minor: number) => {
    const got: { case: string; value: any }[] = [];
    const ch = { state: "ready", client: { signingKey: new Uint8Array(32).fill(n) }, sendV2: (_k: string, f: { body: { case: string; value: unknown } }) => (got.push(f.body as never), true), close: () => {} };
    m.clientFrame(ch as never, fromJson(ClientFrameSchema, { hello: { models: [2], minor } }));
    m.clientFrame(ch as never, fromJson(ClientFrameSchema, { send: { clientSeq: "1", ref: { instance: "i", session: "s" }, subscribe: {} } }));
    return got;
  };
  const old = client(1, ENDED_MINOR - 1);
  const now = client(2, ENDED_MINOR);
  const kids = (got: { case: string; value: any }[]) => got.find((f) => f.case === "snapshot")!.value.state.children.map((c: any) => c.id);
  assert.deepEqual(kids(old), ["c1"]);
  assert.deepEqual(kids(now), ["c0", "c1"]);
  // c1 ends: the old client hears it went, the new one how it ended.
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ child: { ...running, state: { status: 1, stopReason: 3, error: "boom" }, canStop: false, canMessage: false, endedAt: "9" } }] } }));
  const last = (got: { case: string; value: any }[]) => got.filter((f) => f.case === "changes").at(-1)!.value.events.at(-1).body;
  assert.deepEqual([last(old).case, last(old).value.childId], ["childRemoved", "c1"]);
  assert.deepEqual([last(now).case, last(now).value.state.stopReason, last(now).value.state.error], ["child", 3, "boom"]);
  // What pircd holds is the adapter's.
  assert.equal(m.state("i", "s")!.children.length, 2);
});
