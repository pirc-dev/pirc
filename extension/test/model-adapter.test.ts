// The adapter's frames at local version 4: Manifest, then a Snapshot of each
// session, Events only after it, all again on a reconnect; commands and
// history answered.
import { create, toBinary } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { test } from "node:test";
import { HistoryPageSchema, ManifestSchema, PircdFrameSchema } from "@pirc/protocol/local";
import { SessionCommandSchema } from "@pirc/protocol/session";
import { ModelAdapter, tail, WINDOW, type ModelFrame } from "../src/model/adapter.ts";
import { ModelSession, orderOf } from "../src/model/session.ts";

function rig() {
  const sent: ModelFrame[] = [];
  let up = true;
  const a = new ModelAdapter({ sendFrame: (f) => (up ? (sent.push(f), true) : false) }, () => create(ManifestSchema, { minor: 5 }));
  const handler = { async prompt() { return "u1"; }, async answer() {}, async setSetting() {}, async action() {} };
  const s = new ModelSession({ sessionId: "s1", emit: a.emitter("s1"), handler, run: "r1" });
  a.add(s);
  return { a, s, sent, down: () => { up = false; a.lost(); }, upAgain: () => { up = true; } };
}

test("nothing is sent before a connection; then Manifest, Snapshot, Events, in that order, again after a reconnect", async () => {
  const { a, s, sent, down, upAgain } = rig();
  s.item({ id: "u", kind: { case: "user", value: { text: "hi" } } });
  s.flush();
  assert.equal(sent.length, 0);
  a.onConnected();
  assert.deepEqual(sent.map((f) => f.case), ["manifest", "snapshot"]);
  s.item({ id: "a", kind: { case: "agent", value: {} } });
  s.flush();
  assert.deepEqual(sent.map((f) => f.case), ["manifest", "snapshot", "events"]);
  down();
  s.append("a", 0, "lost");
  s.flush();
  upAgain();
  a.onConnected();
  assert.deepEqual(sent.map((f) => f.case), ["manifest", "snapshot", "events", "manifest", "snapshot"]);
  const snap = sent[4];
  assert.ok(snap.case === "snapshot");
  const held = snap.value.state?.items.find((i) => i.id === "a");
  assert.ok(held?.kind.case === "agent");
  assert.equal(held.kind.value.blocks[0].text, "lost");
});

test("a command is carried out and replied to by id; an ended session's is refused", async () => {
  const { a, sent } = rig();
  a.onConnected();
  const cmd = (sessionId: string) => create(PircdFrameSchema, { kind: { case: "command", value: { id: 7n, sessionId, client: "phone", command: create(SessionCommandSchema, { body: { case: "prompt", value: { text: "go" } } }) } } });
  a.onFrame(cmd("s1"));
  a.onFrame(cmd("gone"));
  await new Promise((r) => setTimeout(r, 0));
  const replies = sent.filter((f) => f.case === "commandReply").map((f) => (f.case === "commandReply" ? f.value.reply?.body.case : ""));
  assert.deepEqual(replies.sort(), ["accepted", "rejection"]);
});

test("a Snapshot carries the last items, not starting inside a tie; history pages back from the floor, in this run only", () => {
  const { a, s, sent } = rig();
  for (let i = 0; i < WINDOW + 50; i++) s.item({ id: `i${i}`, order: orderOf(1000 + i, 0), kind: { case: "user", value: { text: `${i}` } } });
  a.onConnected();
  const snap = sent.find((f) => f.case === "snapshot");
  assert.ok(snap?.case === "snapshot");
  const st = snap.value.state!;
  assert.equal(st.items.length, WINDOW);
  assert.equal(st.moreBefore, true);
  assert.equal(st.floorOrder, st.items[0].order);
  a.onFrame(create(PircdFrameSchema, { kind: { case: "historyRequest", value: { id: 3n, sessionId: "s1", beforeOrder: st.floorOrder, limit: 30, run: "r1" } } }));
  a.onFrame(create(PircdFrameSchema, { kind: { case: "historyRequest", value: { id: 4n, sessionId: "s1", beforeOrder: st.floorOrder, limit: 30, run: "old" } } }));
  const pages = sent.filter((f) => f.case === "historyPage").map((f) => (f.case === "historyPage" ? f.value : undefined)!);
  assert.equal(pages[0].items.length, 30);
  assert.equal(pages[0].moreBefore, true);
  assert.equal(st.items[0].id, "i50");
  assert.equal(pages[0].items[29].id, "i49");
  assert.equal(pages[1].items.length, 0);
  assert.equal(pages[1].run, "r1");
});

test("tail widens back over a tie", () => {
  const it = (id: string, o: bigint) => ({ id, order: o }) as any;
  const r = tail([it("a", 1n), it("b", 2n), it("c", 2n), it("d", 3n)], 2);
  assert.deepEqual(r.items.map((x: any) => x.id), ["b", "c", "d"]);
  assert.equal(r.more, true);
});

test("past sessions are listed by the adapter's lister, or refused without one", async () => {
  const sent: ModelFrame[] = [];
  const link = { sendFrame: (f: ModelFrame) => (sent.push(f), true) };
  const req = create(PircdFrameSchema, { kind: { case: "pastSessionsRequest", value: { id: 9n, list: { agent: "pi", max: 1 } } } });
  for (const a of [
    new ModelAdapter(link, () => create(ManifestSchema)),
    new ModelAdapter(link, () => create(ManifestSchema), undefined, async (l) => ({ agent: l.agent, sessions: [{ id: "/s/1.jsonl", title: "one" }], next: "1" })),
  ]) {
    a.onConnected();
    a.onFrame(req);
  }
  await new Promise((r) => setTimeout(r, 0));
  const replies = sent.flatMap((f) => (f.case === "pastSessionsReply" ? [f.value] : []));
  assert.equal(replies[0].result.case === "rejected" && replies[0].result.value.code, 8);
  assert.ok(replies[1].result.case === "sessions");
  assert.deepEqual([replies[1].id, replies[1].result.value.sessions[0].id, replies[1].result.value.next], [9n, "/s/1.jsonl", "1"]);
});

test("a history page stays within the byte budget, so a page of big items fits a frame", () => {
  const { a, s, sent } = rig();
  for (let i = 0; i < 300; i++) s.item({ id: `i${i}`, order: orderOf(1000 + i, 0), kind: { case: "user", value: { text: "x".repeat(60_000) } } });
  a.onConnected();
  a.onFrame(create(PircdFrameSchema, { kind: { case: "historyRequest", value: { id: 7n, sessionId: "s1", beforeOrder: s.state.items[299].order, limit: 200, run: "r1" } } }));
  const page = sent.find((f) => f.case === "historyPage");
  assert.ok(page?.case === "historyPage");
  assert.ok(page.value.items.length > 0 && page.value.items.length < 200 && page.value.moreBefore);
  assert.ok(toBinary(HistoryPageSchema, page.value).length <= 4 * 1024 * 1024 + 70_000);
});

test("a reply to a command from an earlier connection is not sent on the next: that pircd numbers its own afresh", async () => {
  const sent: ModelFrame[] = [];
  let finish!: () => void;
  const a = new ModelAdapter({ sendFrame: (f) => (sent.push(f), true) }, () => create(ManifestSchema, { minor: 5 }));
  const handler = { prompt: () => new Promise<string>((r) => (finish = () => r("u1"))), async answer() {}, async setSetting() {}, async action() {} };
  a.add(new ModelSession({ sessionId: "s1", emit: a.emitter("s1"), handler, run: "r1" }));
  a.onConnected();
  a.onFrame(create(PircdFrameSchema, { kind: { case: "command", value: { id: 1n, sessionId: "s1", client: "phone", command: create(SessionCommandSchema, { body: { case: "prompt", value: { text: "go" } } }) } } }));
  a.lost();
  a.onConnected();
  finish();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sent.filter((f) => f.case === "commandReply").length, 0);
});

test("the Manifest is sent again when it changes, on a connection only", () => {
  const sent: ModelFrame[] = [];
  let launch: string[] = [];
  const a = new ModelAdapter({ sendFrame: (f) => (sent.push(f), true) }, () => create(ManifestSchema, { launchCommand: launch, minor: 5 }));
  a.manifestChanged();
  a.onConnected();
  launch = ["pi"];
  a.manifestChanged();
  const m = sent.filter((f) => f.case === "manifest");
  assert.equal(m.length, 2);
  assert.ok(m[1].case === "manifest");
  assert.deepEqual(m[1].value.launchCommand, ["pi"]);
});

test("a notice pircd pushed is said in the session's Snapshots after, so a pircd that restarts pushes it once", () => {
  const { a, sent, down, upAgain } = rig();
  a.onConnected();
  const first = sent.find((f) => f.case === "snapshot");
  assert.ok(first?.case === "snapshot");
  assert.equal(first.value.pushed, 0n);
  assert.equal(a.onFrame(create(PircdFrameSchema, { kind: { case: "pushed", value: { sessionId: "s1", number: 7n } } })), true);
  a.onFrame(create(PircdFrameSchema, { kind: { case: "pushed", value: { sessionId: "s1", number: 3n } } }));
  down();
  upAgain();
  a.onConnected();
  const again = sent.filter((f) => f.case === "snapshot").at(-1);
  assert.ok(again?.case === "snapshot");
  assert.equal(again.value.pushed, 7n);
});

test("Fable review round 3: a Pushed while not on version 4 is left to today's code", () => {
  const { a } = rig();
  assert.equal(a.onFrame(create(PircdFrameSchema, { kind: { case: "pushed", value: { sessionId: "s1", number: 2n } } })), false);
});
