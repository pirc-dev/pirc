// Read marks kept by pircd (SessionInfo.read_at, Read): seeded at a
// session's latest message, set by any client and told to every channel,
// kept by the agent's session ID across a resume, on every derived
// announcement, refused where pircd keeps none, and kept in a file across
// a restart.
/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { create, fromJson, type JsonValue } from "@bufbuild/protobuf";
import { timestampMs } from "@bufbuild/protobuf/wkt";
import { ErrorCode, SessionMessageSchema } from "@pirc/protocol";
import { PiFrameSchema } from "@pirc/protocol/local";
import { ClientFrameSchema, ComputerSchema, SessionCommandSchema, type HostFrame } from "@pirc/protocol/v2";
import { Derivation } from "../src/pircd/derive.ts";
import { ModelHost, NOT_OFFERED, type ModelChannel } from "../src/pircd/model.ts";
import { ReadMarks } from "../src/pircd/reads.ts";

const pi = (j: JsonValue) => fromJson(PiFrameSchema, j);

function make(kept: ReadMarks | null = new ReadMarks()) {
  const reads = kept ?? undefined;
  const model = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, epoch: "E", invalidCode: ErrorCode.INVALID, reads });
  const a = { instance: "i", send: () => {} };
  model.adapterConnected(a);
  const channel = (n: number) => {
    const frames: HostFrame[] = [];
    const ch: ModelChannel = { state: "open", client: { signingKey: new Uint8Array(32).fill(n) }, sendV2: (_k, f) => (frames.push(f), true), close: (code) => assert.fail(`closed ${code}`) };
    model.clientFrame(ch, fromJson(ClientFrameSchema, { hello: { models: [2] } }));
    const entries = () => frames.filter((f) => f.body.case === "session").map((f) => f.body.value as any);
    return { ch, frames, entries, readAt: (s = "s") => entries().filter((e) => e.ref.session === s).at(-1)?.info?.readAt };
  };
  const snap = (session: string, sessionId: string, latestAt?: number, instance = a) =>
    model.adapterFrame(instance, pi({ snapshot: { sessionId: session, state: { info: { sessionId, ...(latestAt ? { latest: { text: "hi", at: String(latestAt) } } : {}) } } } }));
  const read = (session: string, at: number) =>
    new Promise<any>((done) => model.sessionCommand("i", session, create(SessionCommandSchema, { idempotencyKey: `k${at}`, body: { case: "read", value: { at: BigInt(at) } } }), { key: new Uint8Array(32).fill(9), name: "phone", done }));
  return { model, a, channel, snap, read };
}

test("a session first seen is read up to its latest message, or 1 before one", () => {
  const t = make();
  const c = t.channel(1);
  t.snap("s", "conv", 5000);
  t.snap("e", "empty");
  assert.equal(c.readAt("s"), 5000n);
  assert.equal(c.readAt("e"), 1n);
});

test("a Read from one device moves the mark on every channel, and back for unread", async () => {
  const t = make();
  const phone = t.channel(1);
  const browser = t.channel(2);
  t.snap("s", "conv", 5000);
  // The agent replies: the latest message is newer than the mark, so it is news.
  t.model.adapterFrame(t.a, pi({ events: { sessionId: "s", events: [{ info: { sessionId: "conv", latest: { text: "done", at: "7000" } } }] } }));
  assert.equal(browser.readAt(), 5000n, "an adapter's info keeps pircd's mark");
  const r = await t.read("s", 7000);
  assert.equal(r.body.case, "accepted");
  assert.equal(phone.readAt(), 7000n);
  assert.equal(browser.readAt(), 7000n);
  // Marked unread: a mark before the latest message.
  await t.read("s", 6999);
  assert.equal(browser.readAt(), 6999n);
  // The same mark again changes nothing on the channels.
  const n = browser.entries().length;
  await t.read("s", 6999);
  assert.equal(browser.entries().length, n);
});

test("a resumed conversation in a new process keeps its mark, and both processes of it move together", async () => {
  const t = make();
  const c = t.channel(1);
  t.snap("s", "conv", 5000);
  await t.read("s", 9000);
  const b = { instance: "j", send: () => {} };
  t.model.adapterConnected(b);
  t.snap("s2", "conv", 9500, b);
  assert.equal(c.readAt("s2"), 9000n);
  await t.read("s", 9500);
  assert.equal(c.readAt("s"), 9500n);
  assert.equal(c.readAt("s2"), 9500n);
});

test("today's clients get the mark in the announcement, and SetRead becomes a Read", () => {
  const t = make();
  t.snap("s", "conv", 5000);
  const state = t.model.state("i", "s")!;
  const d = new Derivation("i", "s", { computer: () => create(ComputerSchema), budget: () => 1 << 20 }, 0n);
  const a = d.announcement(state);
  assert.equal(a.readAt && timestampMs(a.readAt), 5000);
  assert.ok(a.requests.includes("set_read"));
  const m = create(SessionMessageSchema, { requestId: "r", body: { case: "setRead", value: { requestId: "r", at: { seconds: 7n, nanos: 0 } } } });
  const out = d.translate(m, state) as any;
  assert.equal(out.kind, "command");
  assert.equal(out.command.body.case, "read");
  assert.equal(out.command.body.value.at, 7000n);
});

test("a pircd that keeps no marks sets none and refuses a Read", async () => {
  const t = make(null);
  const c = t.channel(1);
  t.snap("s", "conv", 5000);
  assert.equal(c.readAt(), 0n);
  const r = await t.read("s", 5000);
  assert.equal(r.code, NOT_OFFERED);
  const d = new Derivation("i", "s", { computer: () => create(ComputerSchema), budget: () => 1 << 20 }, 0n);
  const a = d.announcement(t.model.state("i", "s")!);
  assert.equal(a.readAt, undefined);
  assert.ok(!a.requests.includes("set_read"));
});

test("marks are kept in their file across a restart", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "pirc-reads-")), "read.json");
  const reads = new ReadMarks(file);
  const t = make(reads);
  t.snap("s", "conv", 5000);
  await t.read("s", 8000);
  reads.flush();
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { conv: "8000" });
  const again = make(new ReadMarks(file));
  const c = again.channel(1);
  again.snap("s", "conv", 9000);
  assert.equal(c.readAt(), 8000n, "not seeded again at the latest message");
});
