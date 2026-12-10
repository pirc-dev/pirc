// pi on the session model: a real Live over a fake pi, its messages turned
// into the model's events, and clients' commands into Live's requests.
import { create } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { test } from "node:test";
import { QuestionKind } from "@pirc/protocol";
import { emptyState, reduce, SessionCommandSchema, type SessionEvent } from "@pirc/protocol/session";

import { Live } from "../src/live.ts";
import { PiModel } from "../src/pi/model.ts";
import { Questions } from "../src/questions.ts";
import { assistant, FakePi, FakeSink, user } from "./fake-pi.ts";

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
  model = new PiModel(live, { sessionId: "s1", emit: (b) => sent.push(...b) });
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
