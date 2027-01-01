// The web's v2 link (web/core/hosted/model.ts) building today's history
// from the log, against frames as pircd sends them: the entries before the
// path it holds are paged in up to the one missing (channel.proto Older),
// each page taken whenever it comes, even after the leaf moved, until the
// path is whole; a page that brings nothing new ends the paging.
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionAnnouncementSchema, SessionMessageSchema, type SessionMessage } from "@pirc/protocol";
import { ClientFrameSchema, conversation, HostFrameSchema, type ClientFrame, type SessionState } from "@pirc/protocol/v2";
import { FRAME_MAX, type ClientChannel } from "@pirc/relay-client/channel";
import { SessionFrameSchema, type SessionFrame } from "@pirc/protocol/v1alpha2";

import { HISTORY_MS, ModelLink, UPLOAD_PART } from "../core/hosted/model.ts";
import { UPLOAD_PART_MAX } from "../../extension/src/pircd/model.ts";

const conversationIds = (s: SessionState | undefined) => (s ? conversation(s, "").entries.map((e) => e.id) : []);
type Init = Parameters<typeof create<typeof HostFrameSchema>>[1];
const entry = (id: string, parent: string) => ({ id, parent, kind: { case: "agent" as const, value: { blocks: [{ kind: 1, text: id }], stopReason: 1 } } });

function rig() {
  const sent: ClientFrame[] = [];
  const frames: SessionFrame[] = [];
  const channel = { sendV2: (b: Uint8Array) => (sent.push(fromBinary(ClientFrameSchema, b)), true), close: () => {} } as unknown as ClientChannel;
  const link = new ModelLink({ channel, frame: (f) => frames.push(create(SessionFrameSchema, f)) });
  const host = (f: Init) => link.receive(toBinary(HostFrameSchema, create(HostFrameSchema, f)));
  const ref = { instance: "pi-a", session: "s1" };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const lastSend = () => {
    const b = sent.at(-1)!.body;
    return b.case === "send" ? b.value : assert.fail(`not a send: ${b.case}`);
  };
  const reply = (clientSeq: bigint, upto: string, entries: ReturnType<typeof entry>[]) =>
    host({ body: { case: "reply", value: { clientSeq, result: { case: "older", value: { upto, entries } } } } });
  // Today's histories given to the Client, as the IDs of their items.
  const histories = () =>
    frames
      .filter((f) => f.body.case === "message")
      .map((f) => fromBinary(SessionMessageSchema, f.body.value as Uint8Array))
      .filter((x: SessionMessage) => x.body.case === "history")
      .map((x) => (x.body.value as { items: { entryId: string }[] }).items.map((i) => i.entryId));
  link.start();
  host({ body: { case: "session", value: { ref, info: { title: "one" } } } });
  link.watch("pi-a", "s1");
  const ask = () => {
    const m = create(SessionMessageSchema, { body: { case: "historyRequest", value: { requestId: "h1", limit: 0 } } });
    assert.ok(link.sendSession("pi-a", "s1", toBinary(SessionMessageSchema, m)));
  };
  return { link, sent, frames, host, ref, tick, lastSend, reply, histories, ask };
}

test("the entries before the path held are paged in up to the one missing; a page is taken after the leaf moved, and paging goes on from the new path", async () => {
  const r = rig();
  r.host({ body: { case: "snapshot", value: { ref: r.ref, epoch: "e1", seq: 1n, state: { leaf: "e5", entries: [entry("e4", "e3"), entry("e5", "e4")] } } } });
  r.ask();
  await r.tick();
  const first = r.lastSend();
  assert.equal(first.body.case, "older");
  assert.equal(first.body.value.upto, "e3");

  // The agent moves to a branch b4 off e3 that the client never had: the
  // page up to e3 is still right, and kept; then b4 is asked for.
  r.host({ body: { case: "changes", value: { ref: r.ref, seq: 2n, events: [{ body: { case: "moved", value: { leaf: "b4" } } }] } } });
  r.reply(first.clientSeq, "e3", [entry("e2", "e1"), entry("e3", "e2")]);
  await r.tick();
  const second = r.lastSend();
  assert.notEqual(second.clientSeq, first.clientSeq);
  assert.equal(second.body.case === "older" && second.body.value.upto, "b4");
  r.reply(second.clientSeq, "b4", [entry("e1", ""), entry("e2", "e1"), entry("e3", "e2"), entry("b4", "e3")]);
  await r.tick();

  assert.deepEqual(r.histories(), [["e1", "e2", "e3", "b4"]]);
});

test("a page that brings nothing new ends the paging: the history is what there is", async () => {
  const r = rig();
  r.host({ body: { case: "snapshot", value: { ref: r.ref, epoch: "e1", seq: 1n, state: { leaf: "e5", entries: [entry("e4", "e3"), entry("e5", "e4")] } } } });
  r.ask();
  await r.tick();
  const ask = r.lastSend();
  const asks = r.sent.length;
  r.reply(ask.clientSeq, "e3", []);
  await r.tick();
  assert.equal(r.sent.length, asks, "not asked again");
  assert.deepEqual(r.histories(), [["e4", "e5"]]);
});

test("unwatched and watched again: the snapshot right behind the unsubscribe's reply is taken; a refusal of the first subscribe does not undo the second", () => {
  const r = rig();
  const sub1 = r.lastSend();
  assert.equal(sub1.body.case, "subscribe");
  r.host({ body: { case: "snapshot", value: { ref: r.ref, epoch: "e1", seq: 1n, state: { leaf: "e1", entries: [entry("e1", "")] } } } });
  assert.equal(r.link.state("pi-a", "s1")?.entries.length, 1);

  r.link.unwatch("pi-a", "s1");
  const unsub = r.lastSend();
  r.link.watch("pi-a", "s1");
  // In the same turn, no microtask between: the first subscribe refused
  // late, the unsubscribe's reply, then the new subscribe's snapshot.
  r.host({ body: { case: "reply", value: { clientSeq: sub1.clientSeq, result: { case: "rejected", value: { code: 4, message: "late" } } } } });
  r.host({ body: { case: "reply", value: { clientSeq: unsub.clientSeq, result: { case: "done", value: {} } } } });
  r.host({ body: { case: "snapshot", value: { ref: r.ref, epoch: "e2", seq: 1n, state: { leaf: "e2", entries: [entry("e1", ""), entry("e2", "e1")] } } } });
  assert.equal(r.link.state("pi-a", "s1")?.entries.length, 2);
});

test("a page of earlier entries not come in time is not waited for: the history is what there is", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const r = rig();
  r.host({ body: { case: "snapshot", value: { ref: r.ref, epoch: "e1", seq: 1n, state: { leaf: "e5", entries: [entry("e4", "e3"), entry("e5", "e4")] } } } });
  r.ask();
  await Promise.resolve();
  assert.equal(r.lastSend().body.case, "older");
  assert.deepEqual(r.histories(), []);
  t.mock.timers.tick(HISTORY_MS);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.deepEqual(r.histories(), [["e4", "e5"]]);
});

test("muting, pinning and hiding a session only listed, not opened, go as asked; what the list does not offer is refused", async () => {
  const r = rig();
  r.host({ body: { case: "session", value: { ref: { instance: "cc-b", session: "s2" }, info: { title: "two" } } } });
  const send = (body: Parameters<typeof create<typeof SessionMessageSchema>>[1]) => assert.ok(r.link.sendSession("cc-b", "s2", toBinary(SessionMessageSchema, create(SessionMessageSchema, body))));
  const action = () => {
    const s = r.lastSend();
    assert.equal(s.ref?.session, "s2");
    return s.body.case === "command" && s.body.value.body.case === "action" ? s.body.value.body.value : assert.fail(`not an action: ${s.body.case}`);
  };
  send({ body: { case: "setPinned", value: { requestId: "r1", pinned: 1200 } } });
  await r.tick();
  assert.deepEqual([action().id, action().pinned], ["pin", 1200]);
  send({ body: { case: "setHidden", value: { requestId: "r2", hidden: true } } });
  await r.tick();
  assert.equal(action().id, "hide");
  send({ body: { case: "setMuted", value: { requestId: "r3", muted: true } } });
  await r.tick();
  assert.equal(action().id, "mute");
  const before = r.sent.length;
  send({ body: { case: "compact", value: { requestId: "r4" } } });
  await r.tick();
  assert.equal(r.sent.length, before);
});

test("a session only listed, not opened, is announced with what the list's menu does: quit, stop, rename, pin and hide", () => {
  const r = rig();
  r.host({ body: { case: "session", value: { ref: { instance: "cc-b", session: "s2" }, info: { title: "two" } } } });
  const f = r.frames.filter((x) => x.sessionId === "s2" && x.body.case === "announcement").at(-1);
  assert.ok(f, "announced");
  const a = fromBinary(SessionAnnouncementSchema, f.body.value as Uint8Array);
  for (const n of ["stop", "abort", "rename", "set_pinned", "set_hidden", "set_muted"]) assert.ok(a.requests.includes(n), n);
  assert.ok(!a.requests.includes("compact"));
});

test("pictures sent inline go ahead as uploads, so a prompt with pictures past a frame still goes; a Send past a frame is refused, not sent", async () => {
  const r = rig();
  const accept = () => r.host({ body: { case: "reply", value: { clientSeq: r.lastSend().clientSeq, result: { case: "command", value: { body: { case: "accepted", value: {} } } } } } });
  // Two pictures at pi's cap, 2 MiB each: inline, twice a frame.
  const a = new Uint8Array(2 << 20);
  const b = new Uint8Array(2 << 20);
  b[0] = 7;
  const m = create(SessionMessageSchema, { body: { case: "prompt", value: { requestId: "p1", text: "what is this", images: [{ mimeType: "image/jpeg", data: a }, { mimeType: "image/jpeg", data: b }] } } });
  assert.ok(r.link.sendSession("pi-a", "s1", toBinary(SessionMessageSchema, m)));
  const refs = new Set<string>();
  const got: number[] = [];
  const parts = 2 * ((2 << 20) / UPLOAD_PART);
  for (let i = 0; i < parts; i++) {
    // Each part within what pircd takes.
    await r.tick();
    const s = r.lastSend();
    const up = s.body.case === "command" && s.body.value.body.case === "upload" ? s.body.value.body.value : assert.fail("not an upload");
    assert.ok(toBinary(ClientFrameSchema, r.sent.at(-1)!).length <= FRAME_MAX - 4096);
    assert.ok(up.data.length <= UPLOAD_PART_MAX, `a part of ${up.data.length} bytes, past pircd's cap`);
    refs.add(up.ref);
    got.push(...up.data.subarray(0, 1), up.data.length);
    accept();
  }
  assert.equal(refs.size, 2);
  assert.equal(got.filter((_, i) => i % 2 === 1).reduce((x, y) => x + y, 0), a.length + b.length);
  assert.equal(got[parts], 7, "the second picture after the first, whole");
  await r.tick();
  const s = r.lastSend();
  const p = s.body.case === "command" && s.body.value.body.case === "prompt" ? s.body.value.body.value : assert.fail("not the prompt");
  assert.deepEqual(p.attachments.map((x) => x.ref), [...refs]);
  assert.ok(p.attachments.every((x) => x.inline.length === 0 && x.mediaType === "image/jpeg"));

  const n = r.sent.length;
  const big = create(SessionMessageSchema, { body: { case: "prompt", value: { requestId: "p2", text: "x".repeat(FRAME_MAX) } } });
  assert.ok(r.link.sendSession("pi-a", "s1", toBinary(SessionMessageSchema, big)));
  await r.tick();
  await r.tick();
  assert.equal(r.sent.length, n, "nothing the computer would end the channel for");
});

test("a watch refused because the computer does not have the session yet (pircd just started, its agent not back) is sent again once the session comes", () => {
  const r = rig();
  const watch = r.lastSend();
  assert.equal(watch.body.case, "subscribe");
  r.host({ body: { case: "reply", value: { clientSeq: watch.clientSeq, result: { case: "rejected", value: { code: 4, message: "no such session" } } } } });
  const subscribes = () => r.sent.filter((f) => f.body.case === "send" && f.body.value.body.case === "subscribe").length;
  assert.equal(subscribes(), 1);
  // The agent comes back: pircd announces the session.
  r.host({ body: { case: "session", value: { ref: r.ref, info: { title: "one" } } } });
  assert.equal(subscribes(), 2, "watched again");
  r.host({ body: { case: "snapshot", value: { ref: r.ref, epoch: "e2", seq: 1n, state: { leaf: "e1", entries: [entry("e1", "")] } } } });
  assert.equal(r.link.state("pi-a", "s1")?.entries.length, 1, "its events come");
  // Refused for another reason, it is not sent again.
  r.link.unwatch("pi-a", "s1");
  r.link.watch("pi-a", "s1");
  r.host({ body: { case: "reply", value: { clientSeq: r.lastSend().clientSeq, result: { case: "rejected", value: { code: 1, message: "invalid" } } } } });
  const n = subscribes();
  r.host({ body: { case: "session", value: { ref: r.ref, info: { title: "one" } } } });
  assert.equal(subscribes(), n);
});

test("a child's log: expanded, it comes as ChildLog and grows with the changes; its items as a session's, earlier ones paged in; let go, it is dropped", async () => {
  const r = rig();
  const child = { id: "c1", kind: 1, title: "scout", state: { status: 2 }, hasEntries: true, canMessage: true };
  r.host({ body: { case: "snapshot", value: { ref: r.ref, epoch: "e1", seq: 1n, state: { leaf: "e1", entries: [entry("e1", "")], children: [child] } } } });
  assert.equal(r.link.childItems("pi-a", "s1", "c1"), undefined);
  const on = r.link.expand("pi-a", "s1", "c1", true);
  const ask = r.lastSend();
  assert.deepEqual([ask.body.case, ask.body.value], ["expand", { $typeName: "pirc.v2alpha1.Expand", childId: "c1", on: true }]);
  r.host({ body: { case: "reply", value: { clientSeq: ask.clientSeq, result: { case: "done", value: {} } } } });
  assert.equal(await on, true);
  const task = { id: "c1/u1", parent: "c1/u0", childId: "c1", kind: { case: "user" as const, value: { text: "map the repo", from: 4 } } };
  r.host({ body: { case: "childLog", value: { ref: r.ref, childId: "c1", seq: 1n, leaf: "c1/u1", entries: [task] } } });
  r.host({ body: { case: "changes", value: { ref: r.ref, seq: 2n, events: [{ body: { case: "appended", value: { childId: "c1", entries: [{ ...entry("c1/a1", "c1/u1"), childId: "c1" }] } } }] } } });
  const got = r.link.childItems("pi-a", "s1", "c1")!;
  assert.deepEqual(got.items.map((i) => [i.entryId, i.body.case]), [["c1/u1", "userMessage"], ["c1/a1", "assistantMessage"]]);
  assert.equal(got.earlier, true);
  // The session's own conversation is untouched.
  assert.deepEqual(r.link.state("pi-a", "s1")!.leaf, "e1");

  const older = r.link.olderChild("pi-a", "s1", "c1");
  const page = r.lastSend();
  assert.deepEqual([page.body.case, page.body.case === "older" && page.body.value.upto], ["older", "c1/u0"]);
  r.host({ body: { case: "reply", value: { clientSeq: page.clientSeq, result: { case: "older", value: { upto: "c1/u0", entries: [{ ...entry("c1/u0", ""), childId: "c1" }] } } } } });
  assert.equal(await older, true);
  assert.equal(r.link.childItems("pi-a", "s1", "c1")!.earlier, false);

  const off = r.link.expand("pi-a", "s1", "c1", false);
  assert.equal(r.link.childItems("pi-a", "s1", "c1"), undefined);
  // What of it was on its way is ignored until pircd answers.
  r.host({ body: { case: "childLog", value: { ref: r.ref, childId: "c1", seq: 2n, leaf: "c1/u1", entries: [task] } } });
  assert.equal(r.link.childItems("pi-a", "s1", "c1"), undefined);
  r.host({ body: { case: "reply", value: { clientSeq: r.lastSend().clientSeq, result: { case: "done", value: {} } } } });
  assert.equal(await off, true);
});

test("a new channel's link carries the last one's copy: subscribed from its position, shown at once, only what it missed applied, no resync", () => {
  const r = rig();
  r.host({ body: { case: "welcome", value: { epoch: "e1" } } });
  r.host({ body: { case: "snapshot", value: { ref: r.ref, epoch: "e1", seq: 5n, state: { leaf: "e2", entries: [entry("e1", ""), entry("e2", "e1")] } } } });
  r.link.close();

  const sent: ClientFrame[] = [];
  const frames: SessionFrame[] = [];
  const channel = { sendV2: (b: Uint8Array) => (sent.push(fromBinary(ClientFrameSchema, b)), true), close: () => {} } as unknown as ClientChannel;
  const next = new ModelLink({ channel, frame: (f) => frames.push(create(SessionFrameSchema, f)), from: r.link.carry() });
  const host = (f: Init) => next.receive(toBinary(HostFrameSchema, create(HostFrameSchema, f)));
  next.start();
  // Watched before pircd lists it, as the page does on a new channel.
  next.watch("pi-a", "s1");
  const sub = sent.at(-1)!.body;
  assert.ok(sub.case === "send" && sub.value.body.case === "subscribe");
  assert.equal(sub.value.body.value.from?.epoch, "e1");
  assert.equal(sub.value.body.value.from?.seq, 5n);
  assert.deepEqual(conversationIds(next.state("pi-a", "s1")), ["e1", "e2"], "its copy shown as it stands, no snapshot waited for");
  host({ body: { case: "welcome", value: { epoch: "e1" } } });
  host({ body: { case: "session", value: { ref: r.ref, info: { title: "one" } } } });
  host({ body: { case: "listed", value: {} } });

  host({ body: { case: "changes", value: { ref: r.ref, seq: 6n, events: [{ body: { case: "appended", value: { entries: [entry("e3", "e2")] } } }] } } });
  assert.deepEqual(conversationIds(next.state("pi-a", "s1")), ["e1", "e2", "e3"]);
  assert.ok(!frames.some((f) => f.body.case === "resync"), "nothing to ask again");
});
