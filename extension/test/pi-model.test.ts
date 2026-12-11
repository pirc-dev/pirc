// pi on the session model: a real Live over a fake pi, its messages turned
// into the model's events, and clients' commands into Live's requests.
import { create } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { QuestionKind } from "@pirc/protocol";
import { emptyState, reduce, SessionCommandSchema, type SessionEvent } from "@pirc/protocol/session";

import { Live } from "../src/live.ts";
import { PiModel } from "../src/pi/model.ts";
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
  });
  await model.load();
  live.onAnnouncementChanged();
  const state = () => (model.model.flush(), reduce(emptyState(), sent));
  const cmd = (body: any, key = "") => model.command(create(SessionCommandSchema, { idempotencyKey: key, body }), "phone");
  return { pi, sink, live, model, state, cmd, sent };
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
  assert.deepEqual(s.items.map((i) => i.kind.case), ["user", "agent"]);
  const reply = s.items[1];
  assert.ok(reply.kind.case === "agent");
  assert.deepEqual(reply.kind.value.blocks.map((b) => b.text), ["hello"]);
  assert.equal(s.items[0].id, "e1");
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
  assert.deepEqual(s.commands?.commands.map((c) => [c.name, c.kind]), [["review", 6]]);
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

test("a prompt goes to pi; slash text is refused, a listed command is sent as one", async () => {
  const { pi, live, cmd } = await setup();
  void cmd({ case: "prompt", value: { text: "fix it" } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pi.sent.at(-1)?.content, "fix it");
  const slash = await cmd({ case: "prompt", value: { text: "/review now" } });
  assert.equal(slash.body.case === "rejection" && slash.body.value.code, 8);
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
  const { pi, live, state, cmd } = await setup();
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
  const reply = state().items.find((i) => i.kind.case === "agent")!;
  assert.match(reply.id, /^m-/);
  const r = await cmd({ case: "action", value: { id: "navigate", itemId: reply.id } });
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
  const it = state().items.find((i) => i.kind.case === "user");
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
  assert.notEqual(reply.body.value.itemId, "");
  live.dispose();
});

test("Fable review: a call with input past the cap keeps its summary, paths and changes when its result comes; a call cut off by a stop is cancelled", async () => {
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
  const t = s.items.find((i) => i.id === "tc1");
  assert.ok(t?.kind.case === "tool");
  assert.deepEqual([t.kind.value.summary, t.kind.value.paths, t.kind.value.changes.length], ["/w/big.txt", ["/w/big.txt"], 1]);
  const change = t.kind.value.changes[0];
  assert.equal(change.kind, 3, "an edit modifies");
  assert.ok(change.patch.length > 0 && change.patch.length <= 16 * 1024, "with its patch, cut");
  const cut = s.items.find((i) => i.id === "tc9");
  assert.ok(cut?.kind.case === "tool");
  assert.deepEqual([cut.kind.value.status, cut.kind.value.cancellable], [5, false]);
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
  live.dispose();
});

test("Fable review round 2: a steered prompt is answered at once; a call that never started is cancelled when the run stops; a sender survives a tree move", async () => {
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
  const call = state().items.find((i) => i.id === "tc5");
  assert.ok(call?.kind.case === "tool");
  assert.equal(call.kind.value.status, 5);
  live.onTree(null as never);
  await wait(20);
  const mine = state().items.find((i) => i.kind.case === "user");
  assert.ok(mine?.kind.case === "user");
  assert.deepEqual([mine.kind.value.from, mine.kind.value.client, mine.kind.value.idempotencyKey], [2, "phone", "k-1"]);
  const again = state().items.find((i) => i.id === "tc5");
  assert.ok(again?.kind.case === "tool");
  assert.equal(again.kind.value.status, 5);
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
  const it = state().items.find((i) => i.kind.case === "user");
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
  const it = state().items.find((i) => i.kind.case === "user" && i.kind.value.text === "typed at the terminal");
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
    const it = state().items.find((i) => i.kind.case === "user");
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
    const it = state().items.find((i) => i.kind.case === "user");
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
    const it = state().items.find((i) => i.kind.case === "user");
    assert.ok(it?.kind.case === "user");
    assert.deepEqual([it.kind.value.from, it.kind.value.client, it.kind.value.idempotencyKey], want);
    live.dispose();
  }
});
