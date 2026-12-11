// Today's protocol from the session model (pircd/derive.ts,
// cases/v2alpha1/derive/README.md): the announcement from a session's
// state and the computer, events numbered one by one, an agent's reply
// streamed as deltas and then whole, a tool call with its progress and
// result, requests as questions, old clients' answers and settings as
// model commands, and the history from pircd's copy.
import assert from "node:assert/strict";
import { test } from "node:test";

import { create, fromJson, type JsonValue } from "@bufbuild/protobuf";
import { ErrorCode, QuestionKind, SessionMessageSchema, StopReason, ThinkingLevel, type SessionMessage } from "@pirc/protocol";
import { applyEvent, ComputerSchema, SessionEventSchema, SessionReplySchema, SessionStateSchema, type SessionEvent, type SessionState } from "@pirc/protocol/v2";

import { Derivation, V1_KEY } from "../src/pircd/derive.ts";

const computer = create(ComputerSchema, {
  name: "laptop",
  hostname: "laptop.local",
  pircdVersion: "0.7.0",
  agents: [{ agent: { id: "claude-code", name: "Claude Code" }, launch: true, pastSessions: true }],
  launchers: [{ id: "rex", name: "Rex" }],
  launcher: "rex",
  parts: [{ name: "Claude Code adapter", version: "0.6.0", status: 2 }],
});

function state(j: JsonValue): SessionState {
  return fromJson(SessionStateSchema, j);
}

const START: JsonValue = {
  info: { sessionId: "s1", name: "tests", folder: "/w/app", agent: { id: "claude-code", name: "Claude Code", version: "2.1.0", adapterVersion: "0.6.0" }, state: { status: 1 }, startedAt: "1700000000000" },
  settings: {
    settings: [
      { id: "model", category: 1, scope: 1, current: "anthropic/opus", values: [{ id: "anthropic/opus", label: "Opus" }, { id: "anthropic/sonnet", label: "Sonnet" }] },
      { id: "effort", category: 2, scope: 1, current: "high", values: [{ id: "low" }, { id: "high" }] },
      { id: "model", category: 1, scope: 2, current: "anthropic/sonnet" },
    ],
  },
  actions: { actions: [{ id: "stop", available: true }, { id: "compact", available: false, unavailableReason: "nothing to compact" }] },
  usage: { contextTokens: "1000", contextWindow: "200000", cost: 0.5, currency: "USD" },
  run: "r1",
};

function derive(d: Derivation, s: SessionState, events: JsonValue[]): SessionMessage[] {
  const es: SessionEvent[] = events.map((e) => fromJson(SessionEventSchema, e));
  for (const e of es) applyEvent(s, e);
  return d.derive(s, es);
}

const bodies = (ms: SessionMessage[]) => ms.map((m) => (m.body.case === "event" ? m.body.value.body.case : m.body.case));
const seqs = (ms: SessionMessage[]) => ms.map((m) => (m.body.case === "event" ? m.body.value.seq : -1n));

test("the announcement from the state and the computer", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 1000n);
  const a = d.announcement(state(START));
  assert.equal(a.name, "tests");
  assert.equal(a.cwd, "/w/app");
  assert.equal(a.hostname, "laptop.local");
  assert.deepEqual([a.model?.provider, a.model?.id, a.model?.name], ["anthropic", "opus", "Opus"]);
  assert.equal(a.thinkingLevel, ThinkingLevel.HIGH);
  assert.equal(a.working, false);
  assert.equal(a.piVersion, "2.1.0");
  assert.equal(a.extensionVersion, "0.6.0");
  assert.equal(a.cost, 0.5);
  assert.equal(a.contextWindow, 200000n);
  assert.equal(a.updateAvailable, "0.7.0", "the adapter's part advises an update");
  assert.equal(a.launcher, "rex");
  assert.deepEqual(a.models, [2]);
  assert.ok(a.requests.includes("abort"));
  assert.ok(!a.requests.includes("compact"), "an action not available is not offered");
  assert.ok(a.requests.includes("set_model") && a.requests.includes("set_thinking_level") && a.requests.includes("launch"));
  const other = state(START);
  other.usage!.currency = "EUR";
  assert.equal(d.announcement(other).cost, undefined, "another currency's cost is not shown");
});

test("an agent's reply: deltas while it streams, then the message whole; numbered one by one", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 1000n);
  const s = state(START);
  d.start(s);
  d.changed(s);
  const a = derive(d, s, [{ item: { id: "a1", order: "1", turnId: "t1", agent: { blocks: [{ kind: 1, text: "" }] } } }, { append: { itemId: "a1", block: 0, text: "Hel" } }, { append: { itemId: "a1", block: 0, text: "lo" } }]);
  assert.deepEqual(bodies(a), ["assistantDelta", "assistantDelta"]);
  assert.deepEqual(seqs(a), [1001n, 1002n]);
  const b = derive(d, s, [{ item: { id: "a1", order: "1", turnId: "t1", agent: { blocks: [{ kind: 1, text: "Hello" }], stopReason: 1 } } }]);
  assert.deepEqual(bodies(b), ["item"]);
  assert.deepEqual(seqs(b), [1003n]);
  const item = (b[0].body.value as { body: { value: { body: { value: { content: { body: { value: string } }[]; stopReason: StopReason } } } } }).body.value.body.value;
  assert.equal(item.content[0].body.value, "Hello");
  assert.equal(item.stopReason, StopReason.STOP);
  assert.deepEqual(bodies(derive(d, s, [{ append: { itemId: "a1", block: 0, text: "!" } }])), [], "nothing after it was sent whole");
});

test("a tool call: the call, its progress, its result; a child's items are not shown", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const s = state(START);
  d.start(s);
  d.changed(s);
  assert.deepEqual(bodies(derive(d, s, [{ item: { id: "x1", order: "2", tool: { name: "Bash", status: 2, input: '{"command":"npm test"}' } } }])), ["item"]);
  assert.deepEqual(bodies(derive(d, s, [{ item: { id: "x1", order: "2", tool: { name: "Bash", status: 2, input: "{}", output: "3 passed" } } }])), ["toolProgress"]);
  const done = derive(d, s, [{ item: { id: "x1", order: "2", tool: { name: "Bash", status: 4, input: "{}", output: "1 failed", exitCode: 1 } } }]);
  assert.deepEqual(bodies(done), ["item"]);
  const r = (done[0].body.value as { body: { value: { entryId: string; body: { value: { isError: boolean; exitCode?: number } } } } }).body.value;
  assert.equal(r.entryId, "x1:result");
  assert.equal(r.body.value.isError, true);
  assert.equal(r.body.value.exitCode, 1);
  s.children.push(fromJson(SessionStateSchema, { children: [{ id: "sub1", hasItems: true }] }).children[0]);
  s.childItems.sub1 = fromJson(SessionStateSchema, { childItems: { sub1: {} } }).childItems.sub1;
  assert.deepEqual(bodies(derive(d, s, [{ item: { id: "k1", order: "3", childId: "sub1", text: "in the subagent" } }])), []);
});

test("a rewind is a branch change; working is said when it changes; the announcement again when it changed", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const s = state(START);
  d.start(s);
  d.changed(s);
  derive(d, s, [{ item: { id: "u1", order: "1", user: { text: "hi" } } }, { item: { id: "u2", order: "2", user: { text: "again" } } }]);
  assert.deepEqual(bodies(derive(d, s, [{ truncate: { afterOrder: "1" } }])), ["branchChanged"]);
  assert.deepEqual(bodies(derive(d, s, [{ info: { ...((START as { info: object }).info), state: { status: 2 } } }])), ["workingChanged", "announcement"]);
});

test("requests as questions, and an old client's answer by the option shown, at the revision it was shown", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const s = state({
    ...(START as object),
    requests: [
      { id: "r1", title: "Run npm test?", revision: 2, permission: { options: [{ id: "allow_once", label: "Allow" }, { id: "always", label: "Always", atComputer: true }, { id: "reject_once", label: "Reject" }] } },
      { id: "r2", title: "Token?", revision: 1, form: { questions: [{ id: "q", kind: 1, secret: true }] } },
      { id: "r3", title: "Proceed?", revision: 1, form: { questions: [{ id: "q", kind: 3 }] } },
      { id: "r4", title: "Sign in", revision: 1, url: { url: "https://example.com/x" } },
    ],
  });
  const qs = d.announcement(s).questions;
  assert.deepEqual(
    qs.map((q) => [q.id, q.kind, q.options, q.answerable]),
    [
      ["r1#2", QuestionKind.SELECT, ["Allow", "Reject"], true],
      ["r2#1", QuestionKind.INPUT, [], false],
      ["r3#1", QuestionKind.CONFIRM, [], true],
      ["r4#1", QuestionKind.CUSTOM, [], false],
    ],
  );
  assert.match(qs[3].message, /example\.com/);
  const answer = (questionId: string, value: JsonValue) => d.translate(fromJson(SessionMessageSchema, { requestId: "q1", answer: { questionId, ...(value as object) } }), s);
  const t = answer("r1#2", { option: 1 });
  assert.equal(t.kind, "command");
  if (t.kind === "command") {
    assert.equal(t.command.idempotencyKey, `${V1_KEY}q1`);
    assert.deepEqual(t.command.body.case === "answer" && [t.command.body.value.requestId, t.command.body.value.optionId, t.command.body.value.revision], ["r1", "reject_once", 2]);
  }
  const stale = answer("r1#1", { option: 0 });
  assert.ok(stale.kind === "reply" && stale.reply.body.case === "error" && stale.reply.body.value.message === "the question changed");
  const gone = answer("r9#1", { option: 0 });
  assert.ok(gone.kind === "reply" && gone.reply.body.case === "error" && gone.reply.body.value.code === ErrorCode.CONFLICT);
  const yes = answer("r3#1", { confirmed: true });
  assert.ok(yes.kind === "command" && yes.command.body.case === "answer" && yes.command.body.value.fields[0].text === "yes");
});

test("settings: the session's own model and thinking level, never a saved default", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const s = state(START);
  const t = d.translate(fromJson(SessionMessageSchema, { setModel: { requestId: "m1", model: { provider: "anthropic", id: "sonnet" } } }), s);
  assert.ok(t.kind === "command" && t.command.body.case === "setSetting" && t.command.body.value.value === "anthropic/sonnet");
  const no = d.translate(fromJson(SessionMessageSchema, { setModel: { requestId: "m2", model: { id: "gpt" } } }), s);
  assert.ok(no.kind === "reply" && no.reply.body.case === "error");
  const level = d.translate(fromJson(SessionMessageSchema, { setThinkingLevel: { requestId: "m3", level: "THINKING_LEVEL_LOW" } }), s);
  assert.ok(level.kind === "command" && level.command.body.case === "setSetting" && level.command.body.value.id === "effort" && level.command.body.value.value === "low");
  const models = d.translate(fromJson(SessionMessageSchema, { listModels: { requestId: "m4" } }), s);
  assert.ok(models.kind === "reply" && models.reply.body.case === "models" && models.reply.body.value.models.length === 2);
  const compact = d.translate(fromJson(SessionMessageSchema, { compact: { requestId: "m5" } }), s);
  assert.ok(compact.kind === "reply" && compact.reply.body.case === "error" && compact.reply.body.value.message === "nothing to compact");
  const r = d.replyOf(fromJson(SessionMessageSchema, { requestId: "m6", abort: {} }), create(SessionReplySchema, { body: { case: "rejection", value: { code: 2, message: "busy" } } }));
  assert.ok(r.body.case === "error" && r.body.value.code === ErrorCode.BUSY);
});

test("the history from pircd's copy, at the seq the client goes on from", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 500n);
  const s = state({
    ...(START as object),
    items: [
      { id: "u1", order: "1", user: { text: "fix it", idempotencyKey: "v1:p1" } },
      { id: "x1", order: "2", tool: { name: "Bash", status: 3, input: "{}", output: "ok" } },
      { id: "a1", order: "3", agent: { blocks: [{ kind: 1, text: "done" }], stopReason: 1 } },
    ],
  });
  d.start(s);
  const h = d.history(s, "h1", 3, "");
  assert.ok(h.body.case === "history");
  assert.equal(h.body.value.seq, 500n);
  assert.deepEqual(
    h.body.value.items.map((i) => i.body.case),
    ["toolCall", "toolResult", "assistantMessage"],
  );
  assert.equal(h.body.value.truncated, true);
  const all = d.history(s, "h2", 0, "");
  assert.ok(all.body.case === "history" && all.body.value.items[0].body.case === "userMessage" && all.body.value.items[0].body.value.requestId === "p1");
});

test("a prompt resent after its reply was lost reaches the agent once", async () => {
  const { ModelHost } = await import("../src/pircd/model.ts");
  const { PiFrameSchema } = await import("@pirc/protocol/local");
  const sent: unknown[] = [];
  const m = new ModelHost({ pircdVersion: "dev", computer: () => computer, log: () => {}, invalidCode: 4 });
  const a = { instance: "cc-1", send: (k: unknown) => sent.push(k) };
  m.adapterConnected(a);
  m.adapterFrame(a, fromJson(PiFrameSchema, { snapshot: { sessionId: "s1", state: { items: [{ id: "u7", order: "1", user: { text: "run the tests", idempotencyKey: "kp5", client: "0102030405060708" } }] } } }));
  const key = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  let reply: unknown;
  m.sessionCommand("cc-1", "s1", fromJson((await import("@pirc/protocol/v2")).SessionCommandSchema, { idempotencyKey: "kp5", prompt: { text: "run the tests" } }), { key, name: "0102030405060708", done: (r) => (reply = r) });
  assert.equal(sent.length, 0, "not passed to the adapter again");
  assert.ok((reply as { body: { case: string; value: { itemId: string } } }).body.case === "accepted" && (reply as { body: { value: { itemId: string } } }).body.value.itemId === "u7");
});

test("a session held from a windowed Replace: today's history pages older items from the adapter", async () => {
  const { ModelHost } = await import("../src/pircd/model.ts");
  const { PiFrameSchema } = await import("@pirc/protocol/local");
  const sent: { case: string; value: { id: bigint; beforeOrder: bigint; run: string } }[] = [];
  const m = new ModelHost({ pircdVersion: "dev", computer: () => computer, log: () => {}, invalidCode: 4 });
  const a = { instance: "cc-1", send: (k: unknown) => void sent.push(k as (typeof sent)[0]) };
  m.adapterConnected(a);
  m.adapterFrame(a, fromJson(PiFrameSchema, { snapshot: { sessionId: "s1", state: { ...(START as object), moreBefore: true, floorOrder: "10", items: [{ id: "a10", order: "10", agent: { blocks: [{ kind: 1, text: "latest" }], stopReason: 1 } }] } } }));
  const s = m.state("cc-1", "s1")!;
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  d.start(s);
  const held = d.history(s, "h1", 200, "");
  assert.ok(held.body.case === "history" && held.body.value.truncated && held.body.value.items.length === 1, "pircd's copy alone says there is more");
  const page = m.older("cc-1", "s1", s.floorOrder, 200);
  const q = sent.find((x) => x.case === "historyRequest")!;
  assert.equal(q.value.beforeOrder, 10n);
  m.adapterFrame(a, fromJson(PiFrameSchema, { historyPage: { id: String(q.value.id), run: "r1", moreBefore: false, items: [{ id: "u1", order: "1", user: { text: "first" } }] } }));
  const p = (await page)!;
  const all = d.history(s, "h2", 200, "", p.items, p.moreBefore);
  assert.ok(all.body.case === "history");
  assert.deepEqual(all.body.value.items.map((i) => i.body.case), ["userMessage", "assistantMessage"]);
  assert.equal(all.body.value.truncated, false);
});

const hreq = (limit: number, after = "") => create(SessionMessageSchema, { body: { case: "historyRequest", value: { requestId: "h", limit, afterEntryId: after } } });
const historyOf = (d: Derivation, s: SessionState, limit: number, after = "") => {
  const t = d.translate(hreq(limit, after), s);
  assert.ok(t.kind === "reply" && t.reply.body.case === "history");
  return t.reply.body.value;
};

test("a history asked while a reply streams leaves it out, and its deltas and end still come", () => {
  const s = state({ ...(START as object), info: { sessionId: "s1", state: { status: 2 } } });
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  d.start(s);
  derive(d, s, [{ item: { id: "u1", order: "1", user: { text: "hi" } } }, { item: { id: "m1", order: "2", agent: {} } }]);
  derive(d, s, [{ append: { itemId: "m1", block: 0, kind: 1, text: "Hel" } }]);
  assert.deepEqual(historyOf(d, s, 200).items.map((i) => i.entryId), ["u1"]);
  assert.deepEqual(bodies(derive(d, s, [{ append: { itemId: "m1", block: 0, kind: 1, text: "lo" } }])), ["assistantDelta"]);
  const end = derive(d, s, [{ item: { id: "m1", order: "2", agent: { blocks: [{ kind: 1, text: "Hello" }], stopReason: 1 } } }]);
  assert.deepEqual(bodies(end).slice(0, 1), ["item"]);
});

test("catching up after a tool call seen running gives its result", () => {
  const s = state(START);
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  d.start(s);
  derive(d, s, [{ item: { id: "t1", order: "1", tool: { name: "bash", input: "{}", status: 2 } } }]);
  derive(d, s, [{ item: { id: "t1", order: "1", tool: { name: "bash", input: "{}", status: 3, output: "done" } } }]);
  const h = historyOf(d, s, 200, "t1");
  assert.equal(h.fromEntry, true);
  assert.deepEqual(h.items.map((i) => i.entryId), ["t1:result"]);
});

test("more than the limit after the client's entry: the latest, replacing what it has", () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ id: `u${i + 1}`, order: String(i + 1), user: { text: `p${i + 1}` } }));
  const s = state({ ...(START as object), items });
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  d.start(s);
  const h = historyOf(d, s, 3, "u2");
  assert.equal(h.fromEntry, false);
  assert.equal(h.truncated, true);
  assert.deepEqual(h.items.map((i) => i.entryId), ["u8", "u9", "u10"]);
  const few = historyOf(d, s, 3, "u8");
  assert.equal(few.fromEntry, true);
  assert.deepEqual(few.items.map((i) => i.entryId), ["u9", "u10"]);
});

test("a history fits the frame: the oldest dropped, truncated said", async () => {
  const { toBinary } = await import("@bufbuild/protobuf");
  const items = Array.from({ length: 100 }, (_, i) => ({ id: `t${i + 1}`, order: String(i + 1), tool: { name: "read", input: "{}", status: 3, output: "x".repeat(20000) } }));
  const s = state({ ...(START as object), items });
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  d.start(s);
  const t = d.translate(hreq(200), s);
  assert.ok(t.kind === "reply" && t.reply.body.case === "history");
  assert.ok(toBinary(SessionMessageSchema, t.reply).length <= (1 << 20) - 1024);
  assert.equal(t.reply.body.value.truncated, true);
  assert.equal(t.reply.body.value.items.at(-1)?.entryId, "t100:result");
});

test("an old client's launch from a model session runs under its request's ID, beside that session", async () => {
  const { ModelHost } = await import("../src/pircd/model.ts");
  const { ComputerService } = await import("../src/pircd/computer.ts");
  const { PiFrameSchema } = await import("@pirc/protocol/local");
  const m = new ModelHost({ pircdVersion: "dev", computer: () => computer, log: () => {}, invalidCode: 4 });
  const a = { instance: "pi-1", send: () => {} };
  m.adapterConnected(a);
  m.adapterFrame(a, fromJson(PiFrameSchema, { manifest: { agent: { id: "pi", name: "pi", adapterVersion: "1.0.0" }, launchCommand: ["pi"] } }));
  const launched: { launchId: string; beside?: string }[] = [];
  const svc = new ComputerService({ name: "c", hostname: "h", pircdVersion: "dev", model: m, launchers: () => [{ id: "tmux", name: "tmux" }], launcher: () => "tmux", folder: (g: string) => ({ path: g }), launch: async (l) => void launched.push(l), newLaunchId: () => "RANDOM" });
  const s = state({ info: { sessionId: "s1", agent: { id: "pi", name: "pi" } } });
  const d = new Derivation("pi-1", "s1", { computer: () => svc.computer(), budget: () => 1 << 20 }, 0n);
  const t = d.translate(create(SessionMessageSchema, { body: { case: "launch", value: { requestId: "REQ-1", cwd: "/tmp", name: "" } } }), s);
  assert.ok(t.kind === "computer");
  assert.equal(t.launchId, "REQ-1");
  const r = await svc.request(t.request, "client", { launchId: t.launchId!, beside: "pi-1" });
  assert.ok(r.$typeName === "pirc.v2alpha1.ComputerReply" && r.body.case === "launched" && r.body.value.launchId === "REQ-1");
  assert.deepEqual([launched[0]?.launchId, launched[0]?.beside], ["REQ-1", "pi-1"]);
});

test("pictures: a prompt's inline images and a tool's, as today's images, left out when too big for the frame", () => {
  const s = state(START);
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 64 * 1024 }, 0n);
  d.start(s);
  const png = Buffer.from("png-bytes").toString("base64");
  const big = Buffer.alloc(100 * 1024).toString("base64");
  const out = derive(d, s, [
    { item: { id: "u1", order: "1", user: { text: "look", attachments: [{ name: "a.png", mediaType: "image/png", size: "9", inline: png }, { name: "notes.txt", mediaType: "text/plain", size: "5", ref: "r1" }] } } },
    { item: { id: "t1", order: "2", tool: { name: "screenshot", input: "{}", status: 3, output: "ok", images: [{ name: "s.png", mediaType: "image/png", size: "102400", inline: big }] } } },
  ]);
  const items = out.flatMap((m) => (m.body.case === "event" && m.body.value.body.case === "item" ? [m.body.value.body.value] : []));
  const u = items[0]!.body;
  assert.ok(u.case === "userMessage");
  assert.deepEqual(u.value.images.map((i) => [i.mimeType, Buffer.from(i.data).toString()]), [["image/png", "png-bytes"]]);
  assert.deepEqual(u.value.attachments.map((a) => a.name), ["notes.txt"]);
  const r = items.find((i) => i.body.case === "toolResult")!.body;
  assert.ok(r.case === "toolResult");
  assert.equal(r.value.images.length, 1);
  assert.equal(r.value.images[0]!.data.length, 0, "a placeholder: too big for the frame");
});

test("the computer is made once for a while, and afresh when its agents change", async () => {
  const { ModelHost } = await import("../src/pircd/model.ts");
  const { ComputerService } = await import("../src/pircd/computer.ts");
  const m = new ModelHost({ pircdVersion: "dev", computer: () => computer, log: () => {}, invalidCode: 4 });
  let looked = 0;
  let now = 0;
  const svc = new ComputerService({ name: "c", hostname: "h", pircdVersion: "dev", model: m, launchers: () => (looked++, []), launcher: () => "", folder: (g: string) => ({ path: g }), launch: async () => {}, newLaunchId: () => "x", now: () => now });
  svc.computer();
  svc.computer();
  assert.equal(looked, 1);
  svc.changed();
  svc.computer();
  assert.equal(looked, 2);
  now += 5000;
  svc.computer();
  assert.equal(looked, 3);
});

test("an old client's '/name args' naming one of the session's commands runs it", () => {
  const s = state({ ...(START as object), commands: { commands: [{ name: "review", kind: 6 }, { name: "skill:deploy", kind: 3 }, { name: "login", kind: 1, atComputer: true }] } });
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const prompt = (text: string) => {
    const t = d.translate(create(SessionMessageSchema, { body: { case: "prompt", value: { requestId: "r", text } } }), s);
    assert.ok(t.kind === "command" && t.command.body.case === "prompt");
    return [t.command.body.value.command, t.command.body.value.text];
  };
  assert.deepEqual(prompt("/review the diff\nand the tests"), ["review", "the diff\nand the tests"]);
  assert.deepEqual(prompt("/skill:deploy"), ["skill:deploy", ""]);
  assert.deepEqual(prompt("/login"), ["", "/login"], "at the computer: left as text");
  assert.deepEqual(prompt("/etc/hosts is broken"), ["", "/etc/hosts is broken"]);
});

test("a file edit's patches as today's diff", () => {
  const s = state(START);
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  d.start(s);
  const out = derive(d, s, [{ item: { id: "t1", order: "1", tool: { name: "edit", input: "{}", status: 3, output: "ok", changes: [{ path: "a.ts", kind: 3, patch: "--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-x\n+y" }, { path: "b.ts", kind: 3 }] } } }]);
  const r = out.flatMap((m) => (m.body.case === "event" && m.body.value.body.case === "item" ? [m.body.value.body.value.body] : [])).find((b) => b.case === "toolResult");
  assert.ok(r?.case === "toolResult");
  assert.equal(r.value.diff, "--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-x\n+y");
});

test("a tool's progress comes before its result in one batch, cut to the frame; an append to a tool is no reply's delta", () => {
  const s = state(START);
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 64 * 1024 }, 0n);
  d.start(s);
  const out = derive(d, s, [
    { item: { id: "t", order: "1", tool: { name: "bash", status: 2, output: "" } } },
    { item: { id: "t", order: "1", tool: { name: "bash", status: 2, output: "y".repeat(100_000) } } },
    { item: { id: "t", order: "1", tool: { name: "bash", status: 3, output: "done" } } },
  ]);
  const kinds = out.map((m) => (m.body.case === "event" ? (m.body.value.body.case === "item" ? m.body.value.body.value.body.case : m.body.value.body.case) : ""));
  assert.deepEqual(kinds.filter((k) => k !== "workingChanged" && k !== "announcement"), ["toolCall", "toolProgress", "toolResult"]);
  const p = out.find((m) => m.body.case === "event" && m.body.value.body.case === "toolProgress")!;
  assert.ok(p.body.case === "event" && p.body.value.body.case === "toolProgress" && p.body.value.body.value.text.length < 20_000);
  assert.deepEqual(seqs(out), out.map((_, i) => BigInt(i + 1)));
  assert.deepEqual(bodies(derive(d, s, [{ append: { itemId: "t", block: 0, text: "stray" } }])), []);
});

test("an old client's note with an option that takes a written reply is that reply", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const s = state({ ...(START as object), requests: [{ id: "r1", title: "Edit?", revision: 1, permission: { options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No, and tell Claude what to do differently", takesReply: true }] } }] });
  const answer = (value: JsonValue) => d.translate(fromJson(SessionMessageSchema, { requestId: "q1", answer: { questionId: "r1#1", ...(value as object) } }), s);
  const no = answer({ option: 1, note: "use tabs" });
  assert.ok(no.kind === "command" && no.command.body.case === "answer");
  assert.deepEqual([no.command.body.value.optionId, no.command.body.value.reply, no.command.body.value.note], ["no", "use tabs", ""]);
  const yes = answer({ option: 0, note: "thanks" });
  assert.ok(yes.kind === "command" && yes.command.body.case === "answer");
  assert.deepEqual([yes.command.body.value.reply, yes.command.body.value.note], ["", "thanks"]);
});

test("v2 is announced only where its frames fit", () => {
  const small = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 256 * 1024 }, 0n);
  const big = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  assert.deepEqual([small.announcement(state(START)).models, big.announcement(state(START)).models], [[], [2]]);
});

test("the derivation keeps no ended tool's output, and nothing of items pircd no longer holds", () => {
  const s = state(START);
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  d.start(s);
  for (let i = 0; i < 300; i++) {
    derive(d, s, [{ item: { id: `t${i}`, order: String(i + 1), tool: { name: "bash", status: 3, output: "y".repeat(1000) } } }]);
    // pircd's copy keeps the latest only.
    if (s.items.length > 20) s.items = s.items.slice(-20);
  }
  const tools = (d as unknown as { tools: Map<string, { output: string }> }).tools;
  assert.ok(tools.size <= 2 * 20 + 64, `${tools.size} kept`);
  assert.ok([...tools.values()].every((t) => t.output === ""));
});

test("the derivation keeps a running tool pircd no longer holds: when it ends, its call is not sent again", () => {
  const s = state(START);
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  d.start(s);
  derive(d, s, [{ item: { id: "bg", order: "1", tool: { name: "bash", status: 2 } } }]);
  for (let i = 0; i < 300; i++) {
    derive(d, s, [{ item: { id: `u${i}`, order: String(i + 2), user: { text: "x" } } }]);
    if (s.items.length > 20) s.items = s.items.slice(-20);
  }
  const out = derive(d, s, [{ item: { id: "bg", order: "1", tool: { name: "bash", status: 3, output: "done" } } }]);
  const kinds = out.flatMap((m) => (m.body.case === "event" && m.body.value.body.case === "item" ? [m.body.value.body.value.body.case] : []));
  assert.deepEqual(kinds, ["toolResult"]);
});

test("the derivation starting over keeps a running tool it no longer sees: when it ends, its call is not sent again", () => {
  const s = state(START);
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  d.start(s);
  derive(d, s, [{ item: { id: "bg", order: "1", tool: { name: "bash", status: 2 } } }, { item: { id: "u1", order: "2", user: { text: "x" } } }]);
  // The adapter reconnects with its latest items only.
  s.items = s.items.slice(-1);
  d.start(s);
  const out = derive(d, s, [{ item: { id: "bg", order: "1", tool: { name: "bash", status: 3, output: "done" } } }]);
  const kinds = out.flatMap((m) => (m.body.case === "event" && m.body.value.body.case === "item" ? [m.body.value.body.value.body.case] : []));
  assert.deepEqual(kinds, ["toolResult"]);
});

test("an item below pircd's floor that the derivation does not know is not sent again", () => {
  const s = state(START);
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  derive(d, s, [{ item: { id: "bg", order: "1", tool: { name: "bash", status: 3, output: "done" } } }]);
  // pircd's copy keeps the latest only; the derivation starts over on it.
  for (let i = 0; i < 30; i++) derive(d, s, [{ item: { id: `u${i}`, order: String(i + 2), user: { text: "x" } } }]);
  s.items = s.items.slice(-20);
  s.moreBefore = true;
  s.floorOrder = s.items[0]!.order;
  d.start(s);
  const out = d.derive(s, [fromJson(SessionEventSchema, { item: { id: "bg", order: "1", tool: { name: "bash", status: 3, output: "done", durationMs: "5" } } })]);
  assert.deepEqual(bodies(out), []);
});
