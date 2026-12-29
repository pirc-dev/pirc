// pi on the session model: a real Live over a fake pi, its messages turned
// into the model's events, and clients' commands into Live's requests.
import { create } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { QuestionKind } from "@pirc/protocol";
import { conversation, emptyState, reduce, SessionCommandSchema, type SessionEvent } from "@pirc/protocol/session";

import { Live } from "../src/live.ts";
import { LIVE_OUTPUT_MAX, NOTICES_KEPT, PiModel, piEntry } from "../src/pi/model.ts";
import { Questions } from "../src/questions.ts";
import { assistant, FakePi, FakeSink, usage, user } from "./fake-pi.ts";

async function setup() {
  const pi = new FakePi();
  pi.commands = [{ name: "review", source: "prompt", description: "review it" }];
  const sink = new FakeSink();
  const sent: SessionEvent[] = [];
  let model!: PiModel;
  // Live's messages reach the model as they are broadcast.
  const out = sink.out;
  sink.broadcast = (_l, m) => {
    out.push(m);
    model?.onLive(m);
  };
  const live = new Live(pi.api(), pi.ctx(), sink, () => new Uint8Array(32), "i1", "startup", "", { pi: "t", extension: "t" });
  model = new PiModel(live, {
    sessionId: "s1",
    emit: (b) => sent.push(...b),
    saveFile: (_client, name, mimeType, data) => ({ path: `/tmp/up/${name}`, name, mimeType, size: data.length }),
    takeFile: (_client, name, mimeType, path) => ({ path: `/tmp/took/${name}`, name, mimeType, size: path.length }),
  });
  await model.load();
  live.onAnnouncementChanged();
  const state = () => (model.model.flush(), reduce(emptyState(), sent));
  const log = () => conversation(state()).entries;
  const cmd = (body: any, key = "") => model.command(create(SessionCommandSchema, { idempotencyKey: key, body }), "phone");
  return { pi, sink, live, model, state, log, cmd, sent };
}

test("a turn: the prompt, the streamed reply under its id, then whole", async () => {
  const { pi, live, state } = await setup();
  const u = user("hi");
  live.onMessageEnd(u);
  pi.persist(u);
  const a = assistant("hello");
  live.onMessageStart(a);
  live.onMessageUpdate({ type: "message_update", message: a, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hel", partial: a } } as never);
  live.onMessageUpdate({ type: "message_update", message: a, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "lo", partial: a } } as never);
  live.onMessageEnd(a);
  pi.persist(a);
  live.onWorking(false);
  await new Promise((r) => setTimeout(r, 30));
  const s = state();
  const es = conversation(s).entries;
  assert.deepEqual(es.map((e) => [e.id, e.parent, e.kind.case]), [["e1", "", "user"], ["e2", "e1", "agent"]]);
  assert.equal(s.leaf, "e2");
  const reply = es[1]!;
  assert.ok(reply.kind.case === "agent");
  assert.deepEqual(reply.kind.value.blocks.map((b) => b.text), ["hello"]);
  assert.deepEqual(s.live?.replies ?? [], [], "the streamed reply left Live");
  assert.equal(s.info?.agent?.id, "pi");
  live.dispose();
});

test("settings, actions and commands come from pi; a model and thinking level set through Live", async () => {
  const { pi, live, state, cmd } = await setup();
  let s = state();
  const model = s.settings?.settings.find((x) => x.id === "model");
  assert.deepEqual(model?.values.map((v) => v.id), ["p/m", "q/n"]);
  assert.equal(model?.current, "p/m");
  assert.ok(s.actions?.actions.some((a) => a.id === "compact"));
  assert.deepEqual(s.commands?.commands.filter((c) => c.kind !== 1).map((c) => [c.name, c.kind]), [["review", 6]]);
  // pi's built-ins, each run as an action, a setting, or at the computer.
  const how = (n: string) => { const c = s.commands?.commands.find((x) => x.name === n); return c && [c.action, c.setting, c.atComputer]; };
  assert.deepEqual([how("reload"), how("thinking"), how("login")], [["pi/reload", "", false], ["", "effort", false], ["", "", true]]);
  const r = await cmd({ case: "setSetting", value: { id: "model", value: "q/n" } });
  assert.equal(r.body.case, "accepted");
  assert.deepEqual(pi.model, { provider: "q", id: "n" });
  await cmd({ case: "setSetting", value: { id: "effort", value: "high" } });
  assert.equal(pi.thinking, "high");
  live.onAnnouncementChanged();
  await new Promise((r) => setTimeout(r, 10));
  s = state();
  assert.equal(s.settings?.settings.find((x) => x.id === "effort")?.current, "high");
  live.dispose();
});

test("a prompt goes to pi; a listed command typed or sent runs as one; a built-in at the computer is refused", async () => {
  const { pi, live, cmd } = await setup();
  void cmd({ case: "prompt", value: { text: "fix it" } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pi.sent.at(-1)?.content, "fix it");
  void cmd({ case: "prompt", value: { text: "/review  now" } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pi.sent.at(-1)?.content, "/review now");
  const login = await cmd({ case: "prompt", value: { text: "/login" } });
  assert.deepEqual(login.body.case === "rejection" && [login.body.value.code, login.body.value.message], [8, "/login runs only in the terminal"]);
  void cmd({ case: "prompt", value: { command: "review", text: "now" } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pi.sent.at(-1)?.content, "/review now");
  live.dispose();
});

test("pi's dialogs are requests; an answer reaches the dialog", async () => {
  const { sink, live, state, cmd } = await setup();
  const picked = sink.dialogs.ask({ kind: QuestionKind.SELECT, title: "Which?", options: ["a", "b"] }, undefined, () => new Promise<string>(() => {}));
  live.onQuestionsChanged();
  live.onAnnouncementChanged();
  let s = state();
  const r = s.requests[0];
  assert.ok(r?.kind.case === "picker");
  assert.deepEqual(r.kind.value.entries.map((e) => e.label), ["a", "b"]);
  const rep = await cmd({ case: "answer", value: { requestId: r.id, revision: r.revision, optionId: "o1" } });
  assert.equal(rep.body.case, "accepted");
  assert.equal(await picked, "b");
  s = state();
  assert.equal(s.requests.length, 0);
  live.dispose();
});

test("review fix: a streamed reply's item names pi's entry when a client goes to it", async () => {
  const { pi, live, log, cmd } = await setup();
  const u = user("hi");
  live.onMessageEnd(u);
  pi.persist(u);
  const a = assistant("hello");
  live.onMessageStart(a);
  live.onMessageUpdate({ type: "message_update", message: a, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hello", partial: a } } as never);
  live.onMessageEnd(a);
  pi.persist(a);
  live.onWorking(false);
  await new Promise((r) => setTimeout(r, 30));
  const reply = log().find((e) => e.kind.case === "agent")!;
  assert.equal(reply.id, "e2", "pi's entry");
  const r = await cmd({ case: "action", value: { id: "navigate", entryId: reply.id } });
  assert.ok(!(r.body.case === "rejection" && /no such entry/.test(r.body.value.message)), JSON.stringify(r.body.value));
  live.dispose();
});

test("a client's prompt, once pi echoes it, is the client's item with its key", async () => {
  const { pi, live, state, cmd } = await setup();
  const done = cmd({ case: "prompt", value: { text: "from the phone" } }, "k-1");
  await new Promise((r) => setTimeout(r, 10));
  const u = user("from the phone");
  live.onMessageEnd(u);
  pi.persist(u);
  live.onWorking(true);
  const reply = await done;
  await new Promise((r) => setTimeout(r, 30));
  const it = state().entries.find((e) => e.kind.case === "user");
  assert.ok(it?.kind.case === "user");
  assert.deepEqual([it.kind.value.from, it.kind.value.client, it.kind.value.idempotencyKey], [2, "phone", "k-1"]);
  assert.ok(reply.body.case === "accepted");
  live.dispose();
});

test("review fix: with dialogs wired as the host wires them, a client's answer closes the request as answered by it; one answered at pi's terminal as answered outside", async () => {
  const { sink, live, state, cmd, sent } = await setup();
  sink.dialogs = new Questions(() => live.onAnnouncementChanged());
  let atTerminal!: (v: string) => void;
  const one = sink.dialogs.ask({ kind: QuestionKind.SELECT, title: "Which?", options: ["a", "b"] }, undefined, () => new Promise<string>(() => {}));
  const r = state().requests[0];
  await cmd({ case: "answer", value: { requestId: r.id, revision: r.revision, optionId: "o0" } });
  assert.equal(await one, "a");
  void sink.dialogs.ask({ kind: QuestionKind.SELECT, title: "Again?", options: ["y"] }, undefined, () => new Promise<string>((res) => (atTerminal = res)));
  atTerminal("y");
  await new Promise((res) => setTimeout(res, 10));
  state();
  const closed = sent.flatMap((e) => (e.body.case === "requestClosed" ? [[e.body.value.outcome, e.body.value.answeredBy]] : []));
  assert.deepEqual(closed, [[1, "phone"], [2, ""]]);
  live.dispose();
});

test("third review: a dialog Escaped at pi's terminal closes as dismissed, one pi gave up on as withdrawn", async () => {
  const { sink, live, sent } = await setup();
  sink.dialogs = new Questions(() => live.onAnnouncementChanged());
  let escape!: (v: undefined) => void;
  void sink.dialogs.ask({ kind: QuestionKind.SELECT, title: "One?", options: ["a"] }, undefined, () => new Promise<undefined>((res) => (escape = res)));
  escape(undefined);
  await new Promise((res) => setTimeout(res, 5));
  const stop = new AbortController();
  void sink.dialogs.ask({ kind: QuestionKind.SELECT, title: "Two?", options: ["a"] }, { signal: stop.signal }, (o) => new Promise<undefined>((res) => o.signal?.addEventListener("abort", () => res(undefined))));
  stop.abort();
  await new Promise((res) => setTimeout(res, 5));
  live.onAnnouncementChanged();
  const closed = sent.flatMap((e) => (e.body.case === "requestClosed" ? [e.body.value.outcome] : []));
  assert.deepEqual(closed, [6, 4]);
  live.dispose();
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("Fable review: a finished turn's notice and pi's place are in the info, for pushes and the way to the terminal", async () => {
  const { pi, live, state, sink } = await setup();
  sink.place = () => ({ $typeName: "pirc.v1alpha1.Place", kind: "rex", group: "agents", window: "w1", pane: "", display: "" }) as never;
  const u = user("hi");
  live.onMessageEnd(u);
  pi.persist(u);
  live.onWorking(true);
  const a = assistant("done it");
  live.onMessageStart(a);
  live.onMessageEnd(a);
  pi.persist(a);
  live.onWorking(false);
  live.onAnnouncementChanged();
  await wait(20);
  const info = state().info;
  assert.ok(info?.notice && info.notice.number > 0n);
  assert.deepEqual([info.notice.kind, info.notice.text], [1, "done it"]);
  live.dispose();
});

test("Fable review: a prompt's reply names its item, though pi saves it after taking the prompt", async () => {
  const { pi, live, cmd } = await setup();
  const done = cmd({ case: "prompt", value: { text: "from the phone" } }, "k-1");
  await wait(10);
  const u = user("from the phone");
  live.onMessageEnd(u);
  live.onWorking(true);
  await wait(10);
  pi.persist(u);
  live.onMessageStart(assistant("x"));
  const reply = await done;
  assert.ok(reply.body.case === "accepted");
  assert.equal(reply.body.value.entryId, "e1");
  live.dispose();
});

test("Fable review: a call with input past the cap keeps its summary, paths and changes when its result comes; a call cut off by a stop has no result and leaves Live", async () => {
  const { pi, live, state } = await setup();
  live.onWorking(true);
  const big = "x".repeat(70 * 1024);
  const a = { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "edit", arguments: { path: "/w/big.txt", oldText: "a", newText: big } }], api: "x", provider: "p", model: "m", usage, stopReason: "toolUse", timestamp: 0 } as never;
  live.onMessageStart(a);
  live.onMessageEnd(a);
  pi.persist(a);
  live.onToolStart("tc1");
  live.onToolEnd("tc1");
  const r = { role: "toolResult", toolCallId: "tc1", toolName: "edit", content: [{ type: "text", text: "ok" }], isError: false, details: { patch: "--- a\n+++ b\n+x\n" }, timestamp: 0 } as never;
  live.onMessageEnd(r);
  pi.persist(r);
  const b = { role: "assistant", content: [{ type: "toolCall", id: "tc9", name: "bash", arguments: { command: "sleep 100" } }], api: "x", provider: "p", model: "m", usage, stopReason: "toolUse", timestamp: 0 } as never;
  live.onMessageStart(b);
  live.onMessageEnd(b);
  pi.persist(b);
  live.onToolStart("tc9");
  live.onToolUpdate({ toolCallId: "tc9", partialResult: { content: [{ type: "text", text: "..." }] } } as never);
  await wait(20);
  live.onToolEnd("tc9");
  live.onWorking(false);
  await wait(30);
  const s = state();
  const t = s.entries.find((e) => e.id === "e1#tc1");
  assert.ok(t?.kind.case === "call");
  assert.deepEqual([t.kind.value.summary, t.kind.value.paths, t.kind.value.inputCut], ["/w/big.txt", ["/w/big.txt"], true]);
  const res = s.entries.find((e) => e.id === "e2");
  assert.ok(res?.kind.case === "result");
  assert.deepEqual([res.kind.value.callId, res.parent, res.kind.value.changes.length], ["e1#tc1", "e1#tc1", 1]);
  const change = res.kind.value.changes[0]!;
  assert.equal(change.kind, 3, "an edit modifies");
  assert.ok(change.patch.length > 0 && change.patch.length <= 16 * 1024, "with its patch, cut");
  assert.ok(s.entries.some((e) => e.id === "e3#tc9" && e.kind.case === "call"));
  assert.ok(!s.entries.some((e) => e.kind.case === "result" && e.kind.value.callId === "e3#tc9"), "no result");
  assert.deepEqual(Object.keys(s.live?.tools ?? {}), [], "nothing left running");
  live.dispose();
});

test("Fable review: refresh() reads a dialog opened while no one was told", async () => {
  const { sink, live, model, state } = await setup();
  sink.dialogs = new Questions(() => {});
  void sink.dialogs.ask({ kind: QuestionKind.SELECT, title: "Which?", options: ["a"] }, undefined, () => new Promise(() => {}));
  live.onQuestionsChanged();
  assert.equal(state().requests.length, 0);
  model.refresh();
  assert.equal(state().requests.length, 1);
  live.dispose();
});

test("Fable review round 2: Reload is pi/reload; the branches come from pi's tree; a file is saved and named in the prompt", async () => {
  const { pi, live, state, cmd } = await setup();
  assert.ok(state().actions?.actions.some((a) => a.id === "pi/reload"));
  const u = user("hi");
  live.onMessageEnd(u);
  pi.persist(u);
  const tree = await cmd({ case: "listBranches", value: {} });
  assert.ok(tree.body.case === "branches");
  assert.ok(tree.body.value.branches.length >= 1);
  const filing = cmd({ case: "prompt", value: { text: "read this", attachments: [{ name: "a.pdf", mediaType: "application/pdf", size: 3n, inline: new Uint8Array([1, 2, 3]) }] } });
  await wait(10);
  const asked = pi.sent.at(-1)?.content;
  assert.match(JSON.stringify(asked), /\/tmp\/up\/a\.pdf/);
  const echo = user(typeof asked === "string" ? asked : "read this");
  live.onMessageEnd(echo);
  pi.persist(echo);
  const filed = await filing;
  assert.equal(filed.body.case, "accepted", JSON.stringify(filed.body.value));
  // A file pircd saved comes by its path, and is taken from there.
  const taking = cmd({ case: "prompt", value: { text: "watch this", attachments: [{ name: "b.mp4", mediaType: "video/mp4", size: 9n, ref: "r", path: "/x/.part" }] } });
  await wait(10);
  const asked2 = pi.sent.at(-1)?.content;
  assert.match(JSON.stringify(asked2), /\/tmp\/took\/b\.mp4/);
  const echo2 = user(typeof asked2 === "string" ? asked2 : "watch this");
  live.onMessageEnd(echo2);
  pi.persist(echo2);
  assert.equal((await taking).body.case, "accepted");
  live.dispose();
});

test("Fable review round 2: a steered prompt is answered at once; a call that never started is left with no result and nothing running when the run stops; a sender survives a tree move", async () => {
  const { pi, live, state, cmd } = await setup();
  const first = cmd({ case: "prompt", value: { text: "go" } }, "k-1");
  await wait(5);
  const u = user("go");
  live.onMessageEnd(u);
  live.onWorking(true);
  pi.persist(u);
  await first;
  await wait(10);
  const steering = cmd({ case: "prompt", value: { text: "and also", delivery: 2 } });
  await wait(10);
  const said = user("and also");
  const t = performance.now();
  live.onMessageEnd(said);
  pi.persist(said);
  const steer = await steering;
  assert.equal(steer.body.case, "accepted", JSON.stringify(steer.body.value));
  assert.ok(performance.now() - t < 500, "answered once pi took it, with no wait of its own");
  const a = { role: "assistant", content: [{ type: "toolCall", id: "tc5", name: "bash", arguments: { command: "ls" } }], api: "x", provider: "p", model: "m", usage, stopReason: "toolUse", timestamp: 0 } as never;
  live.onMessageStart(a);
  live.onMessageEnd(a);
  pi.persist(a);
  live.onWorking(false);
  await wait(20);
  let s = state();
  assert.ok(s.entries.some((e) => e.id === "e3#tc5" && e.kind.case === "call"));
  assert.deepEqual(Object.keys(s.live?.tools ?? {}), []);
  live.onTree(null as never);
  await wait(20);
  const mine = state().entries.find((e) => e.kind.case === "user");
  assert.ok(mine?.kind.case === "user");
  assert.deepEqual([mine.kind.value.from, mine.kind.value.client, mine.kind.value.idempotencyKey], [2, "phone", "k-1"]);
  s = state();
  assert.ok(s.entries.some((e) => e.id === "e3#tc5"));
  assert.ok(!s.entries.some((e) => e.kind.case === "result"));
  assert.deepEqual(Object.keys(s.live?.tools ?? {}), []);
  live.dispose();
});

test("Fable review round 3: a client's prompt template is the client's, though pi echoes the text it expands to", async () => {
  const { pi, live, state, cmd } = await setup();
  const done = cmd({ case: "prompt", value: { command: "review", text: "now" } }, "k-9");
  await wait(10);
  live.onWorking(true);
  const u = user("Review the code carefully: now");
  live.onMessageEnd(u);
  pi.persist(u);
  await done;
  await wait(20);
  const it = state().entries.find((e) => e.kind.case === "user");
  assert.ok(it?.kind.case === "user");
  assert.deepEqual([it.kind.value.from, it.kind.value.client, it.kind.value.idempotencyKey], [2, "phone", "k-9"]);
  live.dispose();
});

test("Fable review round 4: a client's dismiss closes as dismissed; a template queued behind a run leaves a typed message the computer's; commands are read again after a run", async () => {
  const { pi, sink, live, state, cmd, sent } = await setup();
  sink.dialogs = new Questions(() => live.onAnnouncementChanged());
  const one = sink.dialogs.ask({ kind: QuestionKind.SELECT, title: "Which?", options: ["a", "b"] }, undefined, () => new Promise<string>(() => {}));
  const r = state().requests[0];
  await cmd({ case: "answer", value: { requestId: r.id, revision: r.revision, dismiss: true } });
  await one;
  state();
  const closed = sent.flatMap((e) => (e.body.case === "requestClosed" ? [[e.body.value.outcome, e.body.value.answeredBy]] : []));
  assert.deepEqual(closed, [[6, "phone"]]);
  // pi busy: the template is queued; a message typed meanwhile is pi's own.
  live.onWorking(true);
  await wait(10);
  void cmd({ case: "prompt", value: { command: "review", text: "now", delivery: 3 } }, "k-9");
  await wait(10);
  const typed = user("typed at the terminal");
  live.onMessageEnd(typed);
  pi.persist(typed);
  await wait(20);
  const it = state().entries.find((e) => e.kind.case === "user" && e.kind.value.text === "typed at the terminal");
  assert.ok(it?.kind.case === "user");
  assert.equal(it.kind.value.client, "");
  pi.commands = [...pi.commands, { name: "deploy", source: "extension", description: "ship" }];
  live.onWorking(false);
  await wait(30);
  assert.ok(state().commands?.commands.some((c) => c.name === "deploy"));
  live.dispose();
});

test("Fable review round 5: a template pi refuses, or holds while it compacts, claims no message typed at the computer", async () => {
  {
    const { pi, live, state, cmd } = await setup();
    pi.model = undefined;
    const r = await cmd({ case: "prompt", value: { command: "review", text: "now" } }, "k-1");
    assert.equal(r.body.case, "rejection");
    pi.model = { provider: "p", id: "m" };
    const typed = user("typed at the terminal");
    live.onInput();
    live.onWorking(true);
    live.onMessageEnd(typed);
    pi.persist(typed);
    await wait(30);
    const it = state().entries.find((e) => e.kind.case === "user");
    assert.ok(it?.kind.case === "user");
    assert.deepEqual([it.kind.value.from, it.kind.value.client, it.kind.value.idempotencyKey], [1, "", ""]);
    live.dispose();
  }
  {
    const { pi, live, state, cmd } = await setup();
    live.onCompactStart();
    await wait(5);
    await cmd({ case: "prompt", value: { command: "review", text: "now" } }, "k-2");
    const typed = user("typed during the compaction");
    live.onMessageEnd(typed);
    pi.persist(typed);
    await wait(30);
    const it = state().entries.find((e) => e.kind.case === "user");
    assert.ok(it?.kind.case === "user");
    assert.equal(it.kind.value.client, "");
    live.dispose();
  }
});

test("Fable review rounds 6 to 8: a prompt pi took too long to start is still the client's when it does; a template that timed out claims pi's echo for a while, and no message typed at the computer after", async () => {
  for (const [value, echo, after, want] of [
    [{ text: "hello" }, "hello", 0, [2, "phone", "k-1"]],
    [{ command: "review", text: "now" }, "Review the code carefully: now", 5_000, [2, "phone", "k-1"]],
    [{ command: "review", text: "now" }, "unrelated, typed at the terminal", 30_001, [1, "", ""]],
  ] as const) {
    const { pi, live, state, cmd } = await setup();
    mock.timers.enable({ apis: ["setTimeout"] });
    const done = cmd({ case: "prompt", value }, "k-1");
    await new Promise((r) => setImmediate(r));
    mock.timers.tick(30_001);
    await new Promise((r) => setImmediate(r));
    const r = await done;
    mock.timers.tick(after);
    mock.timers.reset();
    assert.ok(r.body.case === "rejection" && r.body.value.code === 3);
    live.onInput();
    live.onWorking(true);
    const u = user(echo);
    live.onMessageEnd(u);
    pi.persist(u);
    await wait(50);
    const it = state().entries.find((e) => e.kind.case === "user");
    assert.ok(it?.kind.case === "user");
    assert.deepEqual([it.kind.value.from, it.kind.value.client, it.kind.value.idempotencyKey], want);
    live.dispose();
  }
});

// --- the log -----------------------------------------------------------------

const call = (id: string, name: string, args: object) =>
  ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], api: "x", provider: "p", model: "m", usage, stopReason: "toolUse", timestamp: 0 }) as never;
const result = (id: string, text: string) => ({ role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text }], isError: false, timestamp: 0 }) as never;
const appended = (sent: SessionEvent[]) => sent.flatMap((e) => (e.body.case === "appended" ? [e.body.value] : []));

test("the branch's entries are linked in order; a call is <entry>#<call id> and its result points at it", async () => {
  const { pi, live, state } = await setup();
  live.onWorking(true);
  const u = user("run it");
  live.onMessageEnd(u);
  pi.persist(u);
  const a = { role: "assistant", content: [{ type: "text", text: "Running." }, { type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } }, { type: "toolCall", id: "t2", name: "read", arguments: { path: "a.ts" } }], api: "x", provider: "p", model: "m", usage, stopReason: "toolUse", timestamp: 0 } as never;
  live.onMessageStart(a);
  live.onMessageEnd(a);
  pi.persist(a);
  for (const [id, text] of [["t1", "a\nb"], ["t2", "x"]] as const) {
    live.onToolStart(id);
    live.onToolEnd(id);
    const r = result(id, text);
    live.onMessageEnd(r);
    pi.persist(r);
  }
  live.onWorking(false);
  await wait(30);
  const s = state();
  assert.deepEqual(conversation(s).entries.map((e) => [e.id, e.parent, e.kind.case]), [
    ["e1", "", "user"],
    ["e2", "e1", "agent"],
    ["e2#t1", "e2", "call"],
    ["e2#t2", "e2#t1", "call"],
    ["e3", "e2#t2", "result"],
    ["e4", "e3", "result"],
  ]);
  assert.equal(s.leaf, "e4");
  const results = s.entries.flatMap((e) => (e.kind.case === "result" ? [e.kind.value.callId] : []));
  assert.deepEqual(results, ["e2#t1", "e2#t2"]);
  assert.equal(piEntry("e2#t1"), "e2");
  assert.equal(piEntry("e2"), "e2");
  live.dispose();
});

test("each sync appends only the entries not sent yet; a move in pi's tree moves the leaf", async () => {
  const { pi, live, state, sent } = await setup();
  for (const t of ["one", "two"]) {
    const u = user(t);
    live.onMessageEnd(u);
    pi.persist(u);
    const a = assistant(`re ${t}`);
    live.onMessageStart(a);
    live.onMessageEnd(a);
    pi.persist(a);
    await wait(20);
  }
  live.onWorking(false);
  await wait(20);
  state();
  const ids = appended(sent).flatMap((a) => a.entries.map((e) => e.id));
  assert.deepEqual(ids, ["e1", "e2", "e3", "e4"], "each entry sent once");
  assert.equal(state().leaf, "e4");
  // Back to the first reply, at pi's terminal.
  pi.entries = pi.entries.slice(0, 2);
  const before = sent.length;
  live.onTree("e2");
  await wait(20);
  const s = state();
  assert.equal(s.leaf, "e2");
  const after = sent.slice(before);
  assert.ok(after.some((e) => e.body.case === "moved" && e.body.value.leaf === "e2"), "a Moved");
  assert.deepEqual(appended(after).flatMap((a) => a.entries), [], "nothing sent again");
  assert.deepEqual(conversation(s).entries.map((e) => e.id), ["e1", "e2"]);
  assert.equal(s.entries.length, 4, "the other branch is still held");
  live.dispose();
});

test("a streamed reply leaves Live in the same Appended that brings its saved entry", async () => {
  const { pi, live, state, sent } = await setup();
  live.onWorking(true);
  const u = user("hi");
  live.onMessageEnd(u);
  pi.persist(u);
  const a = assistant("hello");
  live.onMessageStart(a);
  live.onMessageUpdate({ type: "message_update", message: a, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hello", partial: a } } as never);
  await wait(80);
  let s = state();
  assert.equal(s.live?.replies.length, 1, "streaming: in Live");
  assert.deepEqual(s.live!.replies[0]!.kind.case === "agent" && s.live!.replies[0]!.kind.value.blocks.map((b) => b.text), ["hello"]);
  live.onMessageEnd(a);
  pi.persist(a);
  await wait(30);
  s = state();
  const brought = appended(sent).find((x) => x.entries.some((e) => e.id === "e2"));
  assert.ok(brought, "e2 appended");
  assert.ok(brought.live, "with Live changed in it");
  assert.deepEqual(brought.live.replies, []);
  assert.deepEqual(s.live?.replies ?? [], []);
  live.dispose();
});

test("a running tool's progress is in Live, its last 16 KiB; its result takes it out", async () => {
  const { pi, live, state } = await setup();
  live.onWorking(true);
  const a = call("t1", "bash", { command: "make" });
  live.onMessageStart(a);
  live.onMessageEnd(a);
  pi.persist(a);
  await wait(20);
  live.onToolStart("t1");
  const out = "é".repeat(10_000) + "END";
  live.onToolUpdate({ toolCallId: "t1", partialResult: { content: [{ type: "text", text: out }] } } as never);
  await wait(20);
  let s = state();
  const t = s.live?.tools["e1#t1"];
  assert.ok(t, "running");
  assert.equal(t.status, 2);
  assert.equal(t.outputCut, true);
  assert.ok(t.output.endsWith("END"));
  assert.ok(new TextEncoder().encode(t.output).length <= LIVE_OUTPUT_MAX);
  assert.ok(new TextEncoder().encode(t.output).length > LIVE_OUTPUT_MAX - 4);
  live.onToolEnd("t1");
  const r = result("t1", "done");
  live.onMessageEnd(r);
  pi.persist(r);
  await wait(30);
  s = state();
  assert.deepEqual(Object.keys(s.live?.tools ?? {}), []);
  assert.ok(s.entries.some((e) => e.kind.case === "result" && e.kind.value.callId === "e1#t1"));
  live.dispose();
});

test("a run's end clears live tools and a reply pi did not save", async () => {
  const { pi, live, state } = await setup();
  live.onWorking(true);
  const a = call("t1", "bash", { command: "sleep 9" });
  live.onMessageStart(a);
  live.onMessageEnd(a);
  pi.persist(a);
  await wait(20);
  live.onToolStart("t1");
  live.onToolUpdate({ toolCallId: "t1", partialResult: { content: [{ type: "text", text: "..." }] } } as never);
  const b = assistant("half a rep");
  live.onMessageStart(b);
  live.onMessageUpdate({ type: "message_update", message: b, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "half a rep", partial: b } } as never);
  await wait(80);
  let s = state();
  assert.ok(s.live?.tools["e1#t1"]);
  assert.equal(s.live?.replies.length, 1);
  live.onWorking(false);
  await wait(30);
  s = state();
  assert.deepEqual(Object.keys(s.live?.tools ?? {}), []);
  assert.deepEqual(s.live?.replies ?? [], []);
  assert.ok(!s.entries.some((e) => e.kind.case === "agent" && e.kind.value.blocks.some((x) => x.text === "half a rep")), "not in the log");
  live.dispose();
});

test("pi's notifications are notices beside the log, the last few", async () => {
  const { live, state } = await setup();
  for (let i = 1; i <= NOTICES_KEPT + 2; i++) live.onNotify(`note ${i}`, i === 7 ? "error" : "info");
  await wait(20);
  const s = state();
  assert.deepEqual(s.panels?.notices.map((n) => n.text), [3, 4, 5, 6, 7].map((i) => `note ${i}`));
  assert.deepEqual(s.panels?.notices.map((n) => n.severity), [1, 1, 1, 1, 3]);
  assert.ok(s.panels?.notices.every((n) => n.at > 0n), "each says when it was shown");
  assert.deepEqual(s.entries, [], "none in the log");
  live.dispose();
});

test("a compaction's first kept entry is pi's, as Live reads it", async () => {
  const { pi, live, state } = await setup();
  const u = user("old");
  live.onMessageEnd(u);
  pi.persist(u);
  const k = user("kept");
  live.onMessageEnd(k);
  const kept = pi.persist(k);
  await wait(20);
  pi.entries.push({ type: "compaction", id: "e9", parentId: null, timestamp: "2026-10-22T00:00:00.000Z", summary: "so far", firstKeptEntryId: kept, tokensBefore: 50 } as never);
  live.onTree("e9");
  await wait(20);
  const c = state().entries.find((e) => e.id === "e9");
  assert.ok(c?.kind.case === "compacted");
  assert.deepEqual([c.kind.value.firstKept, c.parent], [kept, kept]);
  live.dispose();
});

test("an image in pi's chat has a ref its bytes are fetched by, a piece at a time; a ref not held is refused", async () => {
  const { pi, live, state, cmd } = await setup();
  const big = new Uint8Array(700 * 1024).map((_, i) => i % 251);
  const u = { role: "user", content: [{ type: "text", text: "look" }, { type: "image", data: Buffer.from(big).toString("base64"), mimeType: "image/jpeg" }], timestamp: 0 } as never;
  live.onMessageEnd(u);
  pi.persist(u);
  live.onWorking(false);
  const m = state().entries.flatMap((e) => (e.kind.case === "user" ? [e.kind.value] : [])).at(-1);
  const a = m?.attachments[0];
  assert.ok(a && a.ref.startsWith("img:") && a.inline.length === 0 && a.size === BigInt(big.length), JSON.stringify(a?.ref));
  const got: Uint8Array[] = [];
  for (let offset = 0n, more = true; more; ) {
    const r = await cmd({ case: "detail", value: { ref: a.ref, part: 4, offset } });
    assert.ok(r.body.case === "detail", String(r.body.case));
    assert.equal(r.body.value.mediaType, "image/jpeg");
    got.push(r.body.value.data);
    offset += BigInt(r.body.value.data.length);
    more = r.body.value.more;
  }
  assert.equal(got.length, 2, "in two pieces");
  assert.deepEqual(Buffer.concat(got), Buffer.from(big));
  const gone = await cmd({ case: "detail", value: { ref: "img:nope:0", part: 4, offset: 0n } });
  assert.equal(gone.body.case === "rejection" && gone.body.value.code, 4);
  live.dispose();
});

test("pin and hide: offered as they change something, kept in pi's session file, read again by the next Live", async () => {
  const { pi, sink, live, state, cmd } = await setup();
  const offered = async () => {
    live.onAnnouncementChanged();
    await new Promise((r) => setTimeout(r, 10));
    return state().actions?.actions.map((a) => a.id).filter((x) => /pin|hide/.test(x));
  };
  assert.deepEqual(await offered(), ["pin", "hide"]);
  const before = Date.now();
  assert.equal((await cmd({ case: "action", value: { id: "pin" } })).body.case, "accepted");
  assert.ok(live.announcement().pinned >= before, "a pin with no place takes now");
  await cmd({ case: "action", value: { id: "pin", pinned: 7.5 } });
  await cmd({ case: "action", value: { id: "hide" } });
  assert.deepEqual([live.announcement().pinned, live.announcement().hidden], [7.5, true]);
  assert.deepEqual(await offered(), ["pin", "unpin", "unhide"]);
  assert.deepEqual([state().info?.pinned, state().info?.hidden], [7.5, true]);
  // A reload or a resume reads them from the file.
  const again = new Live(pi.api(), pi.ctx(), sink, () => new Uint8Array(32), "i2", "reload", "", { pi: "t", extension: "t" });
  assert.deepEqual([again.announcement().pinned, again.announcement().hidden], [7.5, true]);
  await cmd({ case: "action", value: { id: "unpin" } });
  await cmd({ case: "action", value: { id: "unhide" } });
  assert.deepEqual([live.announcement().pinned, live.announcement().hidden], [0, false]);
  again.dispose();
  live.dispose();
});

test("/session, /export and /copy: actions whose answer goes back to the one who ran them", async () => {
  const { pi, live, state, cmd } = await setup();
  const s = state();
  const how = (n: string) => s.commands?.commands.find((x) => x.name === n)?.action;
  assert.deepEqual([how("session"), how("export"), how("copy")], ["pi/session", "pi/export", "copy"]);
  assert.deepEqual(s.actions?.actions.filter((a) => ["pi/session", "pi/export", "copy"].includes(a.id)).map((a) => [a.id, a.takes]), [["pi/session", []], ["pi/export", [2]], ["copy", []]]);
  const text = (r: Awaited<ReturnType<typeof cmd>>) => (r.body.case === "accepted" ? r.body.value.text : `refused: ${r.body.case === "rejection" ? r.body.value.message : ""}`);
  assert.match(text(await cmd({ case: "prompt", value: { text: "/session" } })), /^File: [\s\S]*Messages\nTotal: 0/);
  assert.match(text(await cmd({ case: "action", value: { id: "pi/session" } })), /Context\n250 of 1,000/);
  assert.equal(text(await cmd({ case: "prompt", value: { text: "/session now" } })), "refused: /session takes nothing after it");
  const out = join(pi.folder, `e-${process.pid}.jsonl`);
  assert.equal(text(await cmd({ case: "prompt", value: { text: `/export ${out}` } })), `Exported to ${out}`);
  assert.ok(existsSync(out));
  assert.equal(text(await cmd({ case: "action", value: { id: "copy" } })), "refused: there is no reply to copy");
  const u = user("hi");
  live.onMessageEnd(u);
  pi.persist(u);
  const a = assistant("the answer");
  live.onMessageStart(a);
  live.onMessageEnd(a);
  pi.persist(a);
  live.onWorking(false);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(text(await cmd({ case: "action", value: { id: "copy" } })), "the answer");
  live.dispose();
});

test("an agent whose built-ins lack them lists none of the three", async () => {
  const pi = new FakePi();
  const live = new Live(pi.api(), pi.ctx(), new FakeSink(), () => new Uint8Array(32), "i1", "startup", "", { pi: "t", extension: "t" });
  const sent: SessionEvent[] = [];
  const model = new PiModel(live, { sessionId: "s1", emit: (b) => sent.push(...b), builtins: [{ name: "compact", description: "c", action: "compact" }] });
  await model.load();
  live.onAnnouncementChanged();
  model.model.flush();
  const ids = reduce(emptyState(), sent).actions?.actions.map((a) => a.id) ?? [];
  assert.ok(ids.includes("compact"));
  assert.deepEqual(ids.filter((x) => ["pi/session", "pi/export", "copy"].includes(x)), []);
  live.dispose();
});
