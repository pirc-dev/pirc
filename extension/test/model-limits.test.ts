// What pircd/model.ts keeps within bounds and in order for v2 clients: an
// event over a frame goes as the session whole, an Older page is cut to a
// frame and answered from pircd's copy when it holds it, the latest of
// each path kept, an upload left unfinished makes room for a new one, a command
// with no key gets one, a prompt naming an upload pircd no longer holds
// goes to the adapter, a request asked again takes a new answer, an
// Older in flight is answered when its session ends, and an instance's
// sessions stay while one of its links is open.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";

import { create, fromJson, toBinary, type JsonValue } from "@bufbuild/protobuf";
import { PiFrameSchema } from "@pirc/protocol/local";
import { ClientFrameSchema, ComputerSchema, EntrySchema, HostFrameSchema, path, SessionCommandSchema, type HostFrame } from "@pirc/protocol/v2";

import { ADAPTER, HELD_BYTES, ModelHost, UPLOAD_PART_MAX } from "../src/pircd/model.ts";

const pi = (j: JsonValue) => fromJson(PiFrameSchema, j);
const FRAME = 1 << 20;

function setup(o: { version?: number; free?: number; now?: () => number } = {}) {
  const toAdapter: { case: string; value: Record<string, unknown> }[] = [];
  const dir = mkdtempSync(join(tmpdir(), "pirc-uploads-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const m = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, invalidCode: 4, epoch: "E", uploadsDir: () => dir, diskFree: () => o.free ?? 2 ** 40, ...(o.now ? { now: o.now } : {}) });
  const a = { instance: "i", version: o.version, send: (k: unknown) => void toAdapter.push(k as (typeof toAdapter)[0]) };
  m.adapterConnected(a);
  m.adapterFrame(a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "s" } } } }));
  const got: HostFrame[] = [];
  const ch = { state: "ready", client: { signingKey: new Uint8Array(32).fill(1) }, sendV2: (_k: string, f: HostFrame) => (got.push(f), true), close: () => {} };
  const send = (j: JsonValue) => m.clientFrame(ch as never, fromJson(ClientFrameSchema, j));
  send({ hello: { models: [2] } });
  send({ send: { clientSeq: "1", ref: { instance: "i", session: "s" }, subscribe: {} } });
  got.length = 0;
  return { m, a, got, send, toAdapter, dir };
}

// A path of `n` entries, each of `text`, ids `${prefix}0`... in order.
const chain = (prefix: string, n: number, text = "x", from = "") =>
  Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, parent: i ? `${prefix}${i - 1}` : from, user: { text } }));
const BIG = "x".repeat(40 * 1024);

test("an event over a frame goes to subscribers as the session whole, in parts that fit", () => {
  const { m, a, got } = setup();
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ appended: { entries: chain("b", 60, BIG) } }] } }));
  assert.ok(got.length > 1 && got.every((f) => f.body.case === "snapshot" && f.body.value.reason === ADAPTER));
  for (const f of got) assert.ok(toBinary(HostFrameSchema, f).length <= FRAME);
  assert.equal(got.flatMap((f) => (f.body.case === "snapshot" ? f.body.value.state!.entries : [])).length, 60);
});

test("an Older page over a frame: its latest entries that fit, saying there is more", () => {
  const { m, a, got, send, toAdapter } = setup();
  send({ send: { clientSeq: "2", ref: { instance: "i", session: "s" }, older: { upto: "o59", limit: 200 } } });
  const q = toAdapter.find((k) => k.case === "historyRequest")!;
  assert.deepEqual([q.value.upto, q.value.limit], ["o59", 200]);
  m.adapterFrame(a, pi({ historyPage: { id: String(q.value.id), page: { upto: "o59", entries: chain("o", 60, BIG), more: false } } }));
  const r = got.find((f) => f.body.case === "reply")!;
  assert.ok(toBinary(HostFrameSchema, r).length <= FRAME);
  assert.ok(r.body.case === "reply" && r.body.value.result.case === "older");
  const o = r.body.value.result.value;
  assert.ok(o.entries.length > 0 && o.entries.length < 60 && o.more);
  assert.equal(o.entries.at(-1)!.id, "o59");
  assert.equal(o.upto, "o59");
});

test("an Older pircd's copy holds the page of is answered from it; one it does not, by the adapter", () => {
  const { m, a, got, send, toAdapter } = setup();
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ appended: { entries: chain("e", 10) } }] } }));
  got.length = 0;
  send({ send: { clientSeq: "2", ref: { instance: "i", session: "s" }, older: { upto: "e6", limit: 3 } } });
  const r = got.find((f) => f.body.case === "reply")!;
  assert.ok(r.body.case === "reply" && r.body.value.result.case === "older");
  assert.deepEqual([r.body.value.result.value.entries.map((e) => e.id), r.body.value.result.value.more], [["e4", "e5", "e6"], true]);
  assert.equal(toAdapter.filter((k) => k.case === "historyRequest").length, 0);
  // Its whole path, from the first entry: nothing before.
  send({ send: { clientSeq: "3", ref: { instance: "i", session: "s" }, older: { upto: "e2", limit: 50 } } });
  const r2 = got.filter((f) => f.body.case === "reply").at(-1)!;
  assert.ok(r2.body.case === "reply" && r2.body.value.result.case === "older" && r2.body.value.result.value.entries.length === 3 && !r2.body.value.result.value.more);
  send({ send: { clientSeq: "4", ref: { instance: "i", session: "s" }, older: { upto: "never-seen", limit: 50 } } });
  assert.equal(toAdapter.filter((k) => k.case === "historyRequest").length, 1);
  send({ send: { clientSeq: "5", ref: { instance: "i", session: "s" }, older: { upto: "", limit: 50 } } });
  const bad = got.filter((f) => f.body.case === "reply").at(-1)!;
  assert.ok(bad.body.case === "reply" && bad.body.value.result.case === "rejected" && bad.body.value.result.value.code === 1);
});

test("an Older in flight is answered gone when its session ends", () => {
  const { m, a, got, send } = setup();
  send({ send: { clientSeq: "2", ref: { instance: "i", session: "s" }, older: { upto: "x", limit: 200 } } });
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ ended: {} }] } }));
  const r = got.find((f) => f.body.case === "reply" && f.body.value.clientSeq === 2n)!;
  assert.ok(r.body.case === "reply" && r.body.value.result.case === "rejected" && r.body.value.result.value.code === 4);
});

test("uploads: one left unfinished makes room; no key gets one; a ref no longer held goes to the adapter", () => {
  const { m, toAdapter } = setup();
  const replies: string[] = [];
  const from = { key: new Uint8Array(32).fill(7), name: "c", done: (r: { $typeName: string; code?: number; body?: { case?: string } }) => void replies.push(r.$typeName === "pirc.v2alpha1.Rejection" ? `rejected ${r.code}` : String(r.body?.case)) };
  const up = (ref: string, size: number) => fromJson(SessionCommandSchema, { upload: { ref, offset: "0", size: String(size), data: Buffer.alloc(1024).toString("base64"), last: false, name: "f", mediaType: "application/pdf" } });
  m.sessionCommand("i", "s", up("A", 15 << 20), from as never);
  m.sessionCommand("i", "s", up("B", 6 << 20), from as never);
  assert.deepEqual(replies, ["accepted", "accepted"]);
  m.sessionCommand("i", "s", fromJson(SessionCommandSchema, { prompt: { text: "no key", attachments: [{ ref: "gone", name: "f", size: "3" }] } }), from as never);
  const cmd = toAdapter.filter((k) => k.case === "command").at(-1)!.value.command as { idempotencyKey: string };
  assert.match(cmd.idempotencyKey, /^[0-9a-f]{32}$/);
});

test("a request asked again takes a new answer while the first was taken", () => {
  const { m, a, toAdapter } = setup();
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ request: { id: "q1", revision: 1, permission: { options: [{ id: "y", label: "Yes" }] } } }] } }));
  const replies: string[] = [];
  const from = { key: new Uint8Array(32).fill(7), name: "c", done: (r: { $typeName: string; code?: number; body?: { case?: string } }) => void replies.push(r.$typeName === "pirc.v2alpha1.Rejection" ? `rejected ${r.code}` : String(r.body?.case)) };
  const answer = (rev: number, key: string) => m.sessionCommand("i", "s", fromJson(SessionCommandSchema, { idempotencyKey: key, answer: { requestId: "q1", revision: rev, optionId: "y" } }), from as never);
  answer(1, "k1");
  const id = toAdapter.filter((k) => k.case === "command").at(-1)!.value.id;
  m.adapterFrame(a, pi({ commandReply: { id: String(id), reply: { accepted: {} } } }));
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ request: { id: "q1", revision: 2, permission: { options: [{ id: "y", label: "Yes" }] } } }] } }));
  answer(2, "k2");
  assert.deepEqual(replies, ["accepted"], "the second went to the adapter, not refused busy");
  assert.equal(toAdapter.filter((k) => k.case === "command").length, 2);
});

test("an instance's sessions stay while one of its links is open", async () => {
  const { m } = setup();
  const a2 = { instance: "i", send: () => {} };
  m.adapterConnected(a2);
  m.adapterClosed(a2);
  await new Promise((r) => setTimeout(r, 2200));
  assert.equal(m.held().length, 1);
});

const sender = (n: number, log: string[], tag: string) => ({
  key: new Uint8Array(32).fill(n),
  name: `c${n}`,
  done: (r: { $typeName: string; code?: number; body?: { case?: string; value?: { code?: number } } }) =>
    void log.push(`${tag}: ${r.$typeName === "pirc.v2alpha1.Rejection" ? `rejected ${r.code}` : r.body?.case === "rejection" ? `rejected ${r.body.value?.code}` : r.body?.case}`),
});

test("a device's unfinished uploads are held by their declared size", () => {
  const { m } = setup();
  const log: string[] = [];
  const from = sender(7, log, "up");
  const part = (ref: string, offset: number, n: number) => fromJson(SessionCommandSchema, { upload: { ref, offset: String(offset), size: String(500 << 20), data: Buffer.alloc(n).toString("base64"), last: false, name: "f", mediaType: "x/y" } });
  for (let i = 0; i < 4; i++) m.sessionCommand("i", "s", part(`u${i}`, 0, 1), from as never);
  for (let i = 0; i < 4; i++) m.sessionCommand("i", "s", part(`u${i}`, 1, 1024), from as never);
  // Each start made room by evicting the one before: only the newest is held.
  assert.deepEqual(log.slice(4), ["up: rejected 1", "up: rejected 1", "up: rejected 1", "up: accepted"]);
});

test("an upload's part of 512 KiB is taken, one past UPLOAD_PART_MAX refused", () => {
  const { m } = setup();
  const log: string[] = [];
  const from = sender(8, log, "up");
  const part = (ref: string, n: number) => fromJson(SessionCommandSchema, { upload: { ref, offset: "0", size: String(2 << 20), data: Buffer.alloc(n).toString("base64"), last: false, name: "f", mediaType: "x/y" } });
  m.sessionCommand("i", "s", part("a", 512 * 1024), from as never);
  m.sessionCommand("i", "s", part("b", UPLOAD_PART_MAX), from as never);
  m.sessionCommand("i", "s", part("c", UPLOAD_PART_MAX + 1), from as never);
  assert.deepEqual(log, ["up: accepted", "up: accepted", "up: rejected 1"]);
  assert.ok(toBinary(SessionCommandSchema, part("b", UPLOAD_PART_MAX)).length < (1 << 20) - 64 * 1024, "a whole part, in its command, fits a frame with room for its framing");
});

test("an answer refused clears no later answer's hold", () => {
  const { m, a, toAdapter } = setup();
  const req = (rev: number) => m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ request: { id: "q1", revision: rev, permission: { options: [{ id: "y", label: "Yes" }] } } }] } }));
  req(1);
  const log: string[] = [];
  const answer = (n: number, rev: number, tag: string) => m.sessionCommand("i", "s", fromJson(SessionCommandSchema, { idempotencyKey: tag, answer: { requestId: "q1", revision: rev, optionId: "y" } }), sender(n, log, tag) as never);
  answer(1, 1, "A");
  const idA = toAdapter.filter((k) => k.case === "command").at(-1)!.value.id;
  req(2);
  answer(2, 2, "B");
  m.adapterFrame(a, pi({ commandReply: { id: String(idA), reply: { rejection: { code: 6, message: "stale" } } } }));
  answer(3, 2, "C");
  assert.deepEqual(log, ["A: rejected 6", "C: rejected 2"]);
  assert.equal(toAdapter.filter((k) => k.case === "command").length, 2);
});

test("a command or Older while the session's link is closed is refused busy; one sent to a link a snapshot moved from is too", async () => {
  const { m, a, send, got } = setup();
  const log: string[] = [];
  m.adapterClosed(a);
  m.sessionCommand("i", "s", fromJson(SessionCommandSchema, { idempotencyKey: "p1", prompt: { text: "hi" } }), sender(1, log, "prompt") as never);
  send({ send: { clientSeq: "9", ref: { instance: "i", session: "s" }, older: { upto: "x", limit: 10 } } });
  assert.deepEqual(log, ["prompt: rejected 2"]);
  const r = got.find((f) => f.body.case === "reply" && f.body.value.clientSeq === 9n)!;
  assert.ok(r.body.case === "reply" && r.body.value.result.case === "rejected" && r.body.value.result.value.code === 2);
  const sentTo: { case: string }[] = [];
  const a2 = { instance: "i", send: (k: unknown) => void sentTo.push(k as { case: string }) };
  m.adapterConnected(a2);
  m.adapterFrame(a2, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "s" } } } }));
  m.sessionCommand("i", "s", fromJson(SessionCommandSchema, { idempotencyKey: "p1", prompt: { text: "hi" } }), sender(1, log, "again") as never);
  assert.equal(sentTo.filter((k) => k.case === "command").length, 1, "the resend goes to the new link");
});

test("a link's sessions end after the grace while another link of its instance stays open", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { m, a } = setup();
    const a2 = { instance: "i", send: () => {} };
    m.adapterConnected(a2);
    m.adapterFrame(a2, pi({ snapshot: { sessionId: "t", state: { info: { sessionId: "t" } } } }));
    mock.timers.tick(3000);
    m.adapterClosed(a);
    mock.timers.tick(3000);
    assert.deepEqual(m.held().map((h) => h.session), ["t"]);
  } finally {
    mock.timers.reset();
  }
});

test("pircd keeps the latest of the session's path, the rest an Older away; a branch left goes", () => {
  const { m, a } = setup();
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ appended: { entries: [{ id: "side", parent: "", user: { text: "a branch left" } }] } }, { moved: { leaf: "" } }] } }));
  const all = chain("i", 1200, "x".repeat(10 * 1024));
  for (const e of all) m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ appended: { entries: [e] } }] } }));
  const s = m.held()[0]!.state;
  const p = path(s, s.leaf);
  assert.ok(p.entries.length < 1200 && p.entries.at(-1)!.id === "i1199" && p.missing !== "");
  assert.equal(s.entries.length, p.entries.length, "nothing but the path's latest");
  assert.ok(s.entries.reduce((n, e) => n + toBinary(EntrySchema, e).length, 0) <= HELD_BYTES);
});

test("a subscribe to a session subscribed already sends it whole, not the events on their way again", () => {
  const { m, a, got, send } = setup();
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ appended: { entries: [{ id: "m", user: { text: "x" } }] } }] } }));
  const at = got.find((f) => f.body.case === "changes")!;
  const seq = at.body.case === "changes" ? at.body.value.seq : 0n;
  got.length = 0;
  // From the position before that event: it would come again.
  send({ send: { clientSeq: "5", ref: { instance: "i", session: "s" }, subscribe: { from: { epoch: "E", seq: String(seq - 1n) } } } });
  assert.deepEqual(got.map((f) => f.body.case), ["reply", "snapshot"]);
});

test("an upload part's kept reply is answered only while the upload holds it", () => {
  const { m } = setup();
  const log: string[] = [];
  const from = sender(7, log, "up");
  const part = (key: string, ref: string, offset: number) => fromJson(SessionCommandSchema, { idempotencyKey: key, upload: { ref, offset: String(offset), size: String(300 << 20), data: Buffer.alloc(1000).toString("base64"), last: false, name: "f", mediaType: "x/y" } });
  m.sessionCommand("i", "s", part("u1", "U", 0), from as never);
  m.sessionCommand("i", "s", part("u2", "U", 1000), from as never);
  // V makes room: U, unfinished, goes.
  m.sessionCommand("i", "s", part("v1", "V", 0), from as never);
  // U's second part again under its key: no longer held, so refused, not "accepted".
  m.sessionCommand("i", "s", part("u2", "U", 1000), from as never);
  assert.deepEqual(log, ["up: accepted", "up: accepted", "up: accepted", "up: rejected 1"]);
});

test("a subscribe after an unsubscribe counts toward the channel's cap", () => {
  const { m, a, got, send } = setup();
  for (let i = 1; i <= 8; i++) m.adapterFrame(a, pi({ snapshot: { sessionId: `s${i}`, state: { info: { sessionId: `s${i}` } } } }));
  for (let i = 1; i <= 7; i++) send({ send: { clientSeq: String(10 + i), ref: { instance: "i", session: `s${i}` }, subscribe: {} } });
  send({ send: { clientSeq: "30", ref: { instance: "i", session: "s1" }, unsubscribe: {} } });
  send({ send: { clientSeq: "31", ref: { instance: "i", session: "s8" }, subscribe: {} } });
  got.length = 0;
  send({ send: { clientSeq: "32", ref: { instance: "i", session: "s1" }, subscribe: {} } });
  const r = got.find((f) => f.body.case === "reply")!;
  assert.ok(r.body.case === "reply" && r.body.value.result.case === "rejected" && r.body.value.result.value.code === 7, "the ninth refused");
});

test("unsubscribe, then subscribe from a position: the session whole, not a change on its way again", () => {
  const { m, a, got, send } = setup();
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ appended: { entries: [{ id: "m", user: { text: "x" } }] } }] } }));
  const at = got.find((f) => f.body.case === "changes")!;
  const seq = at.body.case === "changes" ? at.body.value.seq : 0n;
  send({ send: { clientSeq: "2", ref: { instance: "i", session: "s" }, unsubscribe: {} } });
  got.length = 0;
  send({ send: { clientSeq: "3", ref: { instance: "i", session: "s" }, subscribe: { from: { epoch: "E", seq: String(seq - 1n) } } } });
  assert.deepEqual(got.map((f) => f.body.case), ["reply", "snapshot"]);
});

test("a child's entries go only where the child is expanded; Live to every subscriber", () => {
  const { m, a, got, send } = setup();
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ child: { id: "c1", hasEntries: true } }] } }));
  got.length = 0;
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ appended: { childId: "c1", entries: [{ id: "ca", childId: "c1", user: { text: "x" } }] } }, { live: { replies: [{ id: "cr", childId: "c1", agent: {} }] } }] } }));
  const shown = got.flatMap((f) => (f.body.case === "changes" ? f.body.value.events.map((e) => e.body.case) : []));
  assert.deepEqual(shown, ["live"]);
  send({ send: { clientSeq: "2", ref: { instance: "i", session: "s" }, expand: { childId: "c1", on: true } } });
  const log = got.find((f) => f.body.case === "childLog")!;
  assert.ok(log.body.case === "childLog" && log.body.value.leaf === "ca" && log.body.value.entries.map((e) => e.id).join() === "ca");
  got.length = 0;
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ appended: { childId: "c1", entries: [{ id: "cb", parent: "ca", childId: "c1", user: { text: "y" } }] } }] } }));
  assert.deepEqual(got.flatMap((f) => (f.body.case === "changes" ? f.body.value.events.map((e) => e.body.case) : [])), ["appended"]);
});

test("a subscribe after an unsubscribe, from another epoch's position, comes with that position's reason", () => {
  const { got, send } = setup();
  send({ send: { clientSeq: "2", ref: { instance: "i", session: "s" }, unsubscribe: {} } });
  send({ send: { clientSeq: "3", ref: { instance: "i", session: "s" }, subscribe: { from: { epoch: "OLD", seq: "5" } } } });
  send({ send: { clientSeq: "4", ref: { instance: "i", session: "s" }, unsubscribe: {} } });
  got.length = 0;
  send({ send: { clientSeq: "5", ref: { instance: "i", session: "s" }, subscribe: { from: { epoch: "OLD", seq: "5" } } } });
  const snap = got.find((f) => f.body.case === "snapshot")!;
  assert.ok(snap.body.case === "snapshot" && snap.body.value.reason === 2);
});

test("a refused subscribe leaves an unsubscribed session to come whole", () => {
  const { m, a, got, send } = setup();
  for (let i = 1; i <= 8; i++) m.adapterFrame(a, pi({ snapshot: { sessionId: `s${i}`, state: { info: { sessionId: `s${i}` } } } }));
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ appended: { entries: [{ id: "m", user: { text: "x" } }] } }] } }));
  const at = got.find((f) => f.body.case === "changes")!;
  const seq = String(at.body.case === "changes" ? at.body.value.seq - 1n : 0n);
  send({ send: { clientSeq: "2", ref: { instance: "i", session: "s" }, unsubscribe: {} } });
  for (let i = 1; i <= 8; i++) send({ send: { clientSeq: String(10 + i), ref: { instance: "i", session: `s${i}` }, subscribe: {} } });
  send({ send: { clientSeq: "30", ref: { instance: "i", session: "s" }, subscribe: { from: { epoch: "E", seq } } } });
  send({ send: { clientSeq: "31", ref: { instance: "i", session: "s1" }, unsubscribe: {} } });
  got.length = 0;
  send({ send: { clientSeq: "32", ref: { instance: "i", session: "s" }, subscribe: { from: { epoch: "E", seq } } } });
  assert.ok(got.some((f) => f.body.case === "snapshot"), got.map((f) => f.body.case).join(" "));
});

test("a snapshot waiting its turn keeps a reason that says pircd could not place the client's copy", () => {
  const m = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, invalidCode: 4, epoch: "E" });
  const a = { instance: "i", send() {} };
  m.adapterConnected(a);
  m.adapterFrame(a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "s" } } } }));
  const got: HostFrame[] = [];
  const waiting: (() => HostFrame[])[] = [];
  const ch = { state: "ready", client: { signingKey: new Uint8Array(32).fill(1) }, sendV2: (_k: string, f: HostFrame) => (got.push(f), true), sendWhole: (_k: string, make: () => HostFrame[]) => (waiting.length || waiting.push(make), true), close: () => {} };
  const send = (j: JsonValue) => m.clientFrame(ch as never, fromJson(ClientFrameSchema, j));
  send({ hello: { models: [2] } });
  send({ send: { clientSeq: "1", ref: { instance: "i", session: "s" }, subscribe: {} } });
  m.adapterFrame(a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "s" } } } }));
  const f = waiting[0]!()[0]!;
  assert.ok(f.body.case === "snapshot" && f.body.value.reason === 5, `reason ${f.body.case === "snapshot" ? f.body.value.reason : "-"}`);
});

test("a reason waiting for a snapshot is used up by the one made for a slow client, not left for a later one", () => {
  const m = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, invalidCode: 4, epoch: "E" });
  const a = { instance: "i", send() {} };
  m.adapterConnected(a);
  m.adapterFrame(a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "s" } } } }));
  const got: HostFrame[] = [];
  let due = false;
  const ch = { state: "ready", client: { signingKey: new Uint8Array(32).fill(1) }, sendV2: (_k: string, f: HostFrame) => (got.push(f), true), sendWhole: (_k: string, make: () => HostFrame[]) => (due ? true : (got.push(...make()), true)), close: () => {} };
  const send = (j: JsonValue) => m.clientFrame(ch as never, fromJson(ClientFrameSchema, j));
  send({ hello: { models: [2] } });
  send({ send: { clientSeq: "1", ref: { instance: "i", session: "s" }, subscribe: {} } });
  // The channel has a slow client's snapshot due: the adapter's resync waits for it.
  due = true;
  m.adapterFrame(a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "s" } } } }));
  const slow = m.stale(ch as never, "i", "s", 4)[0]!;
  assert.ok(slow.body.case === "snapshot" && slow.body.value.reason === 4);
  due = false;
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ appended: { entries: [{ id: "m", user: { text: "x" } }] } }] } }));
  const at = got.filter((f) => f.body.case === "changes").at(-1)!;
  const seq = String(at.body.case === "changes" ? at.body.value.seq : 0n);
  got.length = 0;
  send({ send: { clientSeq: "3", ref: { instance: "i", session: "s" }, subscribe: { from: { epoch: "E", seq } } } });
  const f = got.find((x) => x.body.case === "snapshot")!;
  assert.ok(f.body.case === "snapshot" && f.body.value.reason === 1, `reason ${f.body.case === "snapshot" ? f.body.value.reason : "-"}`);
});

test("a snapshot carries an empty leaf for an expanded child pircd holds no log for", () => {
  const { m, a } = setup();
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ child: { id: "c1" } }] } }));
  const h = [...(m as unknown as { sessions: Map<string, unknown> }).sessions.values()][0];
  const frames = (m as unknown as { snapshotFrames: (h: unknown, sub: unknown, reason: number) => HostFrame[] }).snapshotFrames.bind(m);
  const f = frames(h, { expanded: new Set(["c1", "gone"]) }, 3)[0]!;
  assert.ok(f.body.case === "snapshot");
  assert.deepEqual(f.body.value.state!.childLeaves, { c1: "" });
});

test("an empty page from the adapter: it does not hold that entry, and the Older is refused gone", () => {
  const { got, send, toAdapter, m, a } = setup();
  send({ send: { clientSeq: "2", ref: { instance: "i", session: "s" }, older: { upto: "x", limit: 10 } } });
  const q = toAdapter.filter((k) => k.case === "historyRequest").at(-1)!;
  got.length = 0;
  m.adapterFrame(a, pi({ historyPage: { id: String(q.value.id), page: { upto: "x", more: true } } }));
  const r = got.find((f) => f.body.case === "reply")!;
  assert.ok(r.body.case === "reply" && r.body.value.result.case === "rejected" && r.body.value.result.value.code === 4);
});

test("a child's Appended carrying Live, to a subscriber that has not expanded it: that Live, at its number", () => {
  const { m, a, got } = setup();
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ child: { id: "c1", hasEntries: true } }, { live: { replies: [{ id: "cr", childId: "c1", agent: {} }] } }] } }));
  got.length = 0;
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ appended: { childId: "c1", entries: [{ id: "ca", childId: "c1", agent: {} }], live: {} } }] } }));
  const f = got.find((x) => x.body.case === "changes")!;
  assert.ok(f.body.case === "changes");
  assert.deepEqual(f.body.value.events.map((e) => e.body.case), ["live"]);
  assert.equal(f.body.value.seq, 3n);
  const live = f.body.value.events[0]!.body;
  assert.ok(live.case === "live" && live.value.replies.length === 0);
});

test("a snapshot in parts: the first part holds no entry when what it carries besides leaves no room", () => {
  const m = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, invalidCode: 4, epoch: "E", frameBytes: () => 200 * 1024 });
  const a = { instance: "i", send() {} };
  m.adapterConnected(a);
  m.adapterFrame(a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "s" }, live: { replies: [{ id: "r", agent: { blocks: [{ kind: 1, text: "x".repeat(100 * 1024) }] } }] }, entries: chain("e", 4, "y".repeat(50 * 1024)), leaf: "e3" } } }));
  const got: HostFrame[] = [];
  const ch = { state: "ready", client: { signingKey: new Uint8Array(32).fill(1) }, sendV2: (_k: string, f: HostFrame) => (got.push(f), true), close: () => {} };
  m.clientFrame(ch as never, fromJson(ClientFrameSchema, { hello: { models: [2] } }));
  m.clientFrame(ch as never, fromJson(ClientFrameSchema, { send: { clientSeq: "1", ref: { instance: "i", session: "s" }, subscribe: {} } }));
  const parts = got.filter((f) => f.body.case === "snapshot");
  assert.ok(parts.length > 1);
  for (const f of parts) assert.ok(toBinary(HostFrameSchema, f).length <= 200 * 1024 - 64 * 1024, `${toBinary(HostFrameSchema, f).length}`);
  assert.equal(parts.flatMap((f) => (f.body.case === "snapshot" ? f.body.value.state!.entries : [])).length, 4);
});

test("a session ended for one an adapter of another instance holds (Antigravity's /clear) names that one, in its instance", () => {
  const { m, a, got } = setup();
  const b = { instance: "j", send: () => {} };
  m.adapterConnected(b);
  m.adapterFrame(b, pi({ snapshot: { sessionId: "s2", state: { info: { sessionId: "s2", replaces: "s" } } } }));
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ ended: { reason: 2, replacedBy: "s2" } }] } }));
  const v = got.map((f) => f.body).find((b) => b.case === "gone")!.value as any;
  assert.deepEqual([v.ref.instance, v.ref.session, v.replacedBy.instance, v.replacedBy.session], ["i", "s", "j", "s2"]);
});
