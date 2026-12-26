// The adapter's frames at local version 4: Manifest, then a Snapshot of each
// session, Events only after it, all again on a reconnect; commands and
// history answered.
import { create, toBinary } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { test } from "node:test";
import { HistoryPageSchema, ManifestSchema, PircdFrameSchema } from "@pirc/protocol/local";
import { EntrySchema, SessionCommandSchema } from "@pirc/protocol/session";
import { ModelAdapter, tail, WINDOW, type ModelFrame } from "../src/model/adapter.ts";
import { ModelSession } from "../src/model/session.ts";

const user = (id: string, text = id) => ({ id, kind: { case: "user" as const, value: { text } } });

function rig() {
  const sent: ModelFrame[] = [];
  let up = true;
  const a = new ModelAdapter({ sendFrame: (f) => (up ? (sent.push(f), true) : false) }, () => create(ManifestSchema, { minor: 6 }));
  const handler = { async prompt() { return "u1"; }, async answer() {}, async setSetting() {}, async action() {} };
  const s = new ModelSession({ sessionId: "s1", emit: a.emitter("s1"), handler });
  a.add(s);
  return { a, s, sent, down: () => { up = false; a.lost(); }, upAgain: () => { up = true; } };
}

test("nothing is sent before a connection; then Manifest, Snapshot, Events, in that order, again after a reconnect", async () => {
  const { a, s, sent, down, upAgain } = rig();
  s.write([user("u", "hi")]);
  s.flush();
  assert.equal(sent.length, 0);
  a.onConnected();
  assert.deepEqual(sent.map((f) => f.case), ["manifest", "snapshot"]);
  s.setReply("a", { kind: { case: "agent", value: {} } });
  s.flush();
  assert.deepEqual(sent.map((f) => f.case), ["manifest", "snapshot", "events"]);
  down();
  s.replyText("a", 0, "lost");
  s.flush();
  upAgain();
  a.onConnected();
  assert.deepEqual(sent.map((f) => f.case), ["manifest", "snapshot", "events", "manifest", "snapshot"]);
  const snap = sent[4];
  assert.ok(snap.case === "snapshot");
  const held = snap.value.state?.live?.replies.find((i) => i.id === "a");
  assert.ok(held?.kind.case === "agent");
  assert.equal(held.kind.value.blocks[0]!.text, "lost");
  assert.deepEqual(snap.value.state?.entries.map((e) => e.id), ["u"]);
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

test("a Snapshot carries the path's last entries; history pages back along the path from what the adapter keeps, empty for an entry not held", () => {
  const { a, s, sent } = rig();
  s.write(Array.from({ length: WINDOW + 50 }, (_, i) => user(`i${i}`)));
  // A branch: the path the snapshot carries goes through i9, not i10 on.
  s.write([{ ...user("b0"), parent: "i9" }], { linked: true });
  a.onConnected();
  const snap = sent.find((f) => f.case === "snapshot");
  assert.ok(snap?.case === "snapshot");
  const st = snap.value.state!;
  assert.deepEqual(st.entries.map((e) => e.id), [...Array.from({ length: 10 }, (_, i) => `i${i}`), "b0"]);
  assert.equal(st.leaf, "b0");
  s.move(`i${WINDOW + 49}`);
  a.onConnected();
  const last = sent.filter((f) => f.case === "snapshot").at(-1);
  assert.ok(last?.case === "snapshot");
  const st2 = last.value.state!;
  assert.equal(st2.entries.length, WINDOW);
  assert.equal(st2.entries[0]!.id, "i50");
  a.onFrame(create(PircdFrameSchema, { kind: { case: "historyRequest", value: { id: 3n, sessionId: "s1", upto: "i49", limit: 30 } } }));
  a.onFrame(create(PircdFrameSchema, { kind: { case: "historyRequest", value: { id: 4n, sessionId: "s1", upto: "earlier-run", limit: 30 } } }));
  a.onFrame(create(PircdFrameSchema, { kind: { case: "historyRequest", value: { id: 5n, sessionId: "s1", upto: "i5", limit: 30 } } }));
  const pages = sent.filter((f) => f.case === "historyPage").map((f) => (f.case === "historyPage" ? f.value : undefined)!);
  assert.deepEqual(pages.map((p) => p.id), [3n, 4n, 5n]);
  assert.equal(pages[0]!.page!.entries.length, 30);
  assert.deepEqual([pages[0]!.page!.entries[0]!.id, pages[0]!.page!.entries[29]!.id, pages[0]!.page!.more], ["i20", "i49", true]);
  assert.deepEqual([pages[1]!.page!.upto, pages[1]!.page!.entries.length], ["earlier-run", 0]);
  assert.deepEqual([pages[2]!.page!.entries.map((e) => e.id).join(), pages[2]!.page!.more], ["i0,i1,i2,i3,i4,i5", false]);
});

test("tail keeps the last entries within the count and the bytes, at least one", () => {
  const e = (id: string, n = 1) => create(EntrySchema, { id, kind: { case: "user", value: { text: "x".repeat(n) } } });
  const r = tail([e("a"), e("b"), e("c"), e("d")], 2);
  assert.deepEqual(r.entries.map((x) => x.id), ["c", "d"]);
  assert.equal(r.more, true);
  const big = tail([e("a", 100), e("b", 100)], 5, 10);
  assert.deepEqual([big.entries.map((x) => x.id), big.more], [["b"], true]);
  assert.equal(tail([e("a")], 5).more, false);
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
  s.write(Array.from({ length: 300 }, (_, i) => user(`i${i}`, "x".repeat(60_000))));
  a.onConnected();
  a.onFrame(create(PircdFrameSchema, { kind: { case: "historyRequest", value: { id: 7n, sessionId: "s1", upto: "i299", limit: 200 } } }));
  const page = sent.find((f) => f.case === "historyPage");
  assert.ok(page?.case === "historyPage");
  const p = page.value.page!;
  assert.ok(p.entries.length > 0 && p.entries.length < 200 && p.more);
  assert.equal(p.entries.at(-1)?.id, "i299");
  assert.ok(toBinary(HistoryPageSchema, page.value).length <= 4 * 1024 * 1024 + 70_000);
});

test("a reply to a command from an earlier connection is not sent on the next: that pircd numbers its own afresh", async () => {
  const sent: ModelFrame[] = [];
  let finish!: () => void;
  const a = new ModelAdapter({ sendFrame: (f) => (sent.push(f), true) }, () => create(ManifestSchema, { minor: 6 }));
  const handler = { prompt: () => new Promise<string>((r) => (finish = () => r("u1"))), async answer() {}, async setSetting() {}, async action() {} };
  a.add(new ModelSession({ sessionId: "s1", emit: a.emitter("s1"), handler }));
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
  const a = new ModelAdapter({ sendFrame: (f) => (sent.push(f), true) }, () => create(ManifestSchema, { launchCommand: launch, minor: 6 }));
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

test("a prompt's file path reaches the agent only from a pircd at local version 5 or later: below it the path is a client's own", async () => {
  const seen: string[][] = [];
  const out: ModelFrame[] = [];
  const a = new ModelAdapter({ sendFrame: (f) => (out.push(f), true) }, () => create(ManifestSchema, { minor: 6 }));
  const handler = { async prompt(p: { attachments: { path: string }[] }) { seen.push(p.attachments.map((x) => x.path)); return "u1"; }, async answer() {}, async setSetting() {}, async action() {} };
  a.add(new ModelSession({ sessionId: "s1", emit: a.emitter("s1"), handler: handler as never }));
  const send = (id: bigint) => a.onFrame(create(PircdFrameSchema, { kind: { case: "command", value: { id, sessionId: "s1", client: "phone", command: create(SessionCommandSchema, { body: { case: "prompt", value: { text: "x", attachments: [{ name: "k", mediaType: "text/plain", ref: "r", path: "/home/u/.ssh/id_ed25519" }] } } }) } } }));
  a.onConnected(4);
  send(1n);
  await new Promise((r) => setTimeout(r, 0));
  a.onConnected(5);
  send(2n);
  await new Promise((r) => setTimeout(r, 0));
  // Below 5, the file named only by a path did not come: refused, never read.
  const replies = out.flatMap((f) => (f.case === "commandReply" ? [[f.value.id, f.value.reply?.body.case === "rejection" ? f.value.reply.body.value.code : 0]] : []));
  assert.deepEqual(replies, [[1n, 1], [2n, 0]]);
  assert.deepEqual(seen, [["/home/u/.ssh/id_ed25519"]]);
});
