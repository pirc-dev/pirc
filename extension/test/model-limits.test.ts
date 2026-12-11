// What pircd/model.ts keeps within bounds and in order for v2 clients: an
// event over a frame goes as the session whole, an Older page is cut to a
// frame, an upload left unfinished makes room for a new one, a command
// with no key gets one, a prompt naming an upload pircd no longer holds
// goes to the adapter, a request asked again takes a new answer, an
// Older in flight is answered when its session ends, and an instance's
// sessions stay while one of its links is open.
import assert from "node:assert/strict";
import { test } from "node:test";

import { create, fromJson, toBinary, type JsonValue } from "@bufbuild/protobuf";
import { PiFrameSchema } from "@pirc/protocol/local";
import { ClientFrameSchema, ComputerSchema, HostFrameSchema, SessionCommandSchema, type HostFrame } from "@pirc/protocol/v2";

import { ADAPTER, ModelHost } from "../src/pircd/model.ts";

const pi = (j: JsonValue) => fromJson(PiFrameSchema, j);
const FRAME = 1 << 20;

function setup() {
  const toAdapter: { case: string; value: Record<string, unknown> }[] = [];
  const m = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, invalidCode: 4, epoch: "E" });
  const a = { instance: "i", send: (k: unknown) => void toAdapter.push(k as (typeof toAdapter)[0]) };
  m.adapterConnected(a);
  m.adapterFrame(a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "s" }, run: "r1" } } }));
  const got: HostFrame[] = [];
  const ch = { state: "ready", client: { signingKey: new Uint8Array(32).fill(1) }, sendV2: (_k: string, f: HostFrame) => (got.push(f), true), close: () => {} };
  const send = (j: JsonValue) => m.clientFrame(ch as never, fromJson(ClientFrameSchema, j));
  send({ hello: { models: [2] } });
  send({ send: { clientSeq: "1", ref: { instance: "i", session: "s" }, subscribe: {} } });
  got.length = 0;
  return { m, a, got, send, toAdapter };
}

const big = (id: string, order: number) => ({ id, order: String(order), user: { text: "x".repeat(40 * 1024) } });

test("an event over a frame goes to subscribers as the session whole, in parts that fit", () => {
  const { m, a, got } = setup();
  const items = Array.from({ length: 60 }, (_, i) => big(`b${i}`, i + 1));
  m.adapterFrame(a, pi({ events: { sessionId: "s", events: [{ replace: { items } }] } }));
  assert.ok(got.length > 1 && got.every((f) => f.body.case === "snapshot" && f.body.value.reason === ADAPTER));
  for (const f of got) assert.ok(toBinary(HostFrameSchema, f).length <= FRAME);
  assert.equal(got.flatMap((f) => (f.body.case === "snapshot" ? f.body.value.state!.items : [])).length, 60);
});

test("an Older page over a frame: its latest items that fit, saying there is more", () => {
  const { m, a, got, send, toAdapter } = setup();
  send({ send: { clientSeq: "2", ref: { instance: "i", session: "s" }, older: { beforeOrder: "100", limit: 200, run: "r1" } } });
  const q = toAdapter.find((k) => k.case === "historyRequest")!;
  const items = Array.from({ length: 60 }, (_, i) => big(`o${i}`, i + 1));
  m.adapterFrame(a, pi({ historyPage: { id: String(q.value.id), run: "r1", moreBefore: false, items } }));
  const r = got.find((f) => f.body.case === "reply")!;
  assert.ok(toBinary(HostFrameSchema, r).length <= FRAME);
  assert.ok(r.body.case === "reply" && r.body.value.result.case === "older");
  const o = r.body.value.result.value;
  assert.ok(o.items.length > 0 && o.items.length < 60 && o.moreBefore);
  assert.equal(o.items.at(-1)!.id, "o59");
  assert.equal(o.floorOrder, o.items[0]!.order);
});

test("an Older in flight is answered gone when its session ends", () => {
  const { m, a, got, send } = setup();
  send({ send: { clientSeq: "2", ref: { instance: "i", session: "s" }, older: { beforeOrder: "100", limit: 200, run: "r1" } } });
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
