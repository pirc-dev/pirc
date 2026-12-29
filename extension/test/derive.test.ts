// Today's protocol from the session model (pircd/derive.ts,
// cases/v2alpha1/derive/README.md): the announcement from a session's
// state and the computer, events numbered one by one, an agent's reply
// streamed as deltas and then whole, a tool call with its progress and
// result, requests as questions, old clients' answers and settings as
// model commands, and the history from pircd's copy. Each entry of the log
// is today's item it stands for, one for one: nothing is remembered.
import assert from "node:assert/strict";
import { test } from "node:test";

import { create, fromJson, type JsonValue } from "@bufbuild/protobuf";
import { ErrorCode, QuestionKind, SessionMessageSchema, StopReason, ThinkingLevel, type SessionMessage } from "@pirc/protocol";
import { ActionSchema, applyEvent, CommandsSchema, ComputerRequestSchema, ComputerSchema, findEntry, path, SessionEventSchema, SessionReplySchema, SessionStateSchema, type Entry, type SessionEvent, type SessionState } from "@pirc/protocol/v2";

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
};

// The model's events applied to pircd's copy and derived, as ModelHost
// and carry.ts do: entries pircd held already are `repeated`.
function derive(d: Derivation, s: SessionState, events: JsonValue[]): SessionMessage[] {
  const es: SessionEvent[] = events.map((e) => fromJson(SessionEventSchema, e));
  const repeated = new Set<Entry>();
  for (const e of es) {
    if (e.body.case === "appended") for (const x of e.body.value.entries) if (findEntry(s, x.id)) repeated.add(x);
    applyEvent(s, e);
  }
  return d.derive(s, es, repeated);
}

// Entries in the cases' shorthand.
const user = (id: string, parent: string, text = id, more: object = {}) => ({ id, parent, user: { text, ...more } });
const agent = (id: string, parent: string, text: string) => ({ id, parent, agent: { blocks: [{ kind: 1, text }], stopReason: 1 } });
const call = (id: string, parent: string, name = "bash") => ({ id, parent, call: { name, input: "{}" } });
const result = (id: string, parent: string, callId: string, output: string, more: object = {}) => ({ id, parent, result: { callId, status: 3, output, ...more } });

// Today's events in short: an item by its kind and entry id, a delta by
// its message id and text.
const short = (ms: SessionMessage[]) =>
  ms.flatMap((m) => {
    if (m.body.case !== "event") return [];
    const b = m.body.value.body;
    if (b.case === "item") return [`${b.value.body.case} ${b.value.entryId}`];
    if (b.case === "assistantDelta") return [`delta ${b.value.messageId} ${b.value.body.value}`];
    if (b.case === "toolProgress") return [`progress ${b.value.toolCallId} ${b.value.text}`];
    if (b.case === "branchChanged") return [`branch ${b.value.leafId}`];
    return [];
  });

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
  const a = derive(d, s, [{ live: { replies: [{ id: "a1", turnId: "t1", agent: { blocks: [] } }] } }, { replyText: { replyId: "a1", block: 0, text: "Hel" } }, { replyText: { replyId: "a1", block: 0, text: "lo" } }]);
  assert.deepEqual(bodies(a), ["assistantDelta", "assistantDelta"]);
  assert.deepEqual(seqs(a), [1001n, 1002n]);
  const b = derive(d, s, [{ appended: { entries: [{ ...agent("a1", "", "Hello"), turnId: "t1" }], live: {} } }]);
  assert.deepEqual(bodies(b), ["item"]);
  assert.deepEqual(seqs(b), [1003n]);
  const item = (b[0].body.value as { body: { value: { body: { value: { content: { body: { value: string } }[]; stopReason: StopReason } } } } }).body.value.body.value;
  assert.equal(item.content[0].body.value, "Hello");
  assert.equal(item.stopReason, StopReason.STOP);
  assert.deepEqual(bodies(derive(d, s, [{ replyText: { replyId: "a1", block: 0, text: "!" } }])), [], "nothing after it ended");
});

test("a reply's entry under another id than its live reply ends that reply's deltas", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const s = state(START);
  d.start(s);
  const out = derive(d, s, [
    { appended: { entries: [user("u1", "")] } },
    { live: { replies: [{ id: "live-1", agent: { blocks: [] } }] } },
    { replyText: { replyId: "live-1", block: 0, text: "Hi" } },
    { appended: { entries: [agent("m1", "u1", "Hi"), agent("m2", "m1", "and more")], live: {} } },
  ]);
  const items = out.flatMap((m) => (m.body.case === "event" && m.body.value.body.case === "item" && m.body.value.body.value.body.case === "assistantMessage" ? [[m.body.value.body.value.entryId, m.body.value.body.value.body.value.messageId]] : []));
  assert.deepEqual(items, [["m1", "live-1"], ["m2", "m2"]]);
});

// A turn: a prompt, a reply streamed then finished, a tool run with
// progress and its result, a last reply.
const TURN: JsonValue[] = [
  { appended: { entries: [user("u1", "")], leaf: "u1" } },
  { live: { replies: [{ id: "a1", parent: "u1", agent: { blocks: [{ kind: 1, text: "" }] } }] } },
  { replyText: { replyId: "a1", block: 0, text: "Let me " } },
  { replyText: { replyId: "a1", block: 0, text: "look." } },
  { appended: { entries: [agent("a1", "u1", "Let me look.")], leaf: "a1", live: {} } },
  { appended: { entries: [call("c1", "a1")], leaf: "c1", live: { tools: { c1: { status: 2, turnId: "t1" } } } } },
  { live: { tools: { c1: { status: 2, output: "3 passed", turnId: "t1" } } } },
  { live: { tools: { c1: { status: 2, output: "3 passed", turnId: "t1" } } } },
  { appended: { entries: [result("r1", "c1", "c1", "5 passed")], leaf: "r1", live: {} } },
  { appended: { entries: [agent("a2", "r1", "All pass.")], leaf: "a2", live: {} } },
];

test("a turn: each entry once as its item, streamed text as deltas, new tool output as progress", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const s = state(START);
  d.start(s);
  const out = derive(d, s, TURN);
  assert.deepEqual(short(out), ["userMessage u1", "delta a1 Let me ", "delta a1 look.", "assistantMessage a1", "toolCall c1", "progress c1 3 passed", "toolResult r1", "assistantMessage a2"]);
  const p = out.find((m) => m.body.case === "event" && m.body.value.body.case === "toolProgress")!;
  assert.ok(p.body.case === "event" && p.body.value.body.case === "toolProgress" && p.body.value.body.value.turnId === "t1");
  assert.deepEqual(short(derive(d, s, [{ appended: { entries: [result("r1", "c1", "c1", "5 passed")], leaf: "a2" } }])), [], "an entry given again is not sent again");
});

test("an entry appended twice in one batch is sent once, the first time", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const s = state(START);
  d.start(s);
  assert.deepEqual(short(derive(d, s, [{ appended: { entries: [user("u1", "")] } }, { appended: { entries: [user("u1", "")] } }])), ["userMessage u1"]);
});

test("the session's tool progress carried by a child's Appended is sent", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const s = state(START);
  d.start(s);
  derive(d, s, [{ child: { id: "k1", hasEntries: true } }, { appended: { entries: [call("t1", "")], live: { tools: { t1: { status: 2, output: "line 1" } } } } }]);
  const out = derive(d, s, [{ appended: { childId: "k1", entries: [{ ...user("k-u1", ""), childId: "k1" }], live: { tools: { t1: { status: 2, output: "line 1\nline 2" } } } } }]);
  assert.deepEqual(short(out), ["progress t1 line 1\nline 2"]);
});

test("a tool that fails: its result is an error, under its own entry", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const s = state(START);
  d.start(s);
  const out = derive(d, s, [{ appended: { entries: [call("x1", "", "Bash"), result("x1r", "x1", "x1", "1 failed", { status: 4, exitCode: 1 })] } }]);
  assert.deepEqual(short(out), ["toolCall x1", "toolResult x1r"]);
  const r = out.flatMap((m) => (m.body.case === "event" && m.body.value.body.case === "item" ? [m.body.value.body.value.body] : [])).find((b) => b.case === "toolResult");
  assert.ok(r?.case === "toolResult" && r.value.toolCallId === "x1" && r.value.isError && r.value.exitCode === 1);
});

test("a child's entries and live state stay out of today's protocol", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const s = state(START);
  d.start(s);
  const out = derive(d, s, [
    { child: { id: "k1", hasEntries: true } },
    { appended: { entries: [user("u1", "")] } },
    { appended: { childId: "k1", entries: [{ ...user("k-u1", ""), childId: "k1" }], live: { tools: { kc: { status: 2, output: "x", childId: "k1" } }, replies: [{ id: "kr", childId: "k1", agent: {} }] } } },
    { replyText: { replyId: "kr", block: 0, text: "in the child" } },
  ]);
  assert.deepEqual(short(out), ["userMessage u1"]);
});

test("a rewind is a branch change, and the history is the new path; working is said when it changes", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const s = state(START);
  d.start(s);
  d.changed(s);
  derive(d, s, TURN);
  assert.deepEqual(short(derive(d, s, [{ moved: { leaf: "u1" } }, { appended: { entries: [user("u2", "u1", "again")] } }])), ["branch u1", "userMessage u2"]);
  const h = d.history(s, "h", 0, "");
  assert.ok(h.body.case === "history");
  assert.deepEqual(h.body.value.items.map((i) => i.entryId), ["u1", "u2"]);
  assert.deepEqual(bodies(derive(d, s, [{ info: { ...((START as { info: object }).info), state: { status: 2 } } }])), ["workingChanged", "announcement"]);
});

test("waiting on the person: working while a turn runs under it, not for a command's dialog", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const s = state(START);
  d.start(s);
  d.changed(s);
  const info = (START as { info: object }).info;
  const working = (m: SessionMessage[]) => m.flatMap((x) => (x.body.case === "event" && x.body.value.body.case === "workingChanged" ? [x.body.value.body.value.working] : []));
  assert.deepEqual(working(derive(d, s, [{ info: { ...info, state: { status: 3, waitingFor: 1, waitingText: "MCP servers" } } }])), []);
  assert.equal(d.announcement(s).working, false);
  assert.deepEqual(working(derive(d, s, [{ info: { ...info, state: { status: 2 } } }])), [true]);
  assert.deepEqual(working(derive(d, s, [{ info: { ...info, state: { status: 3, waitingFor: 1, waitingText: "Allow?", turn: true } } }])), []);
  assert.equal(d.announcement(s).working, true);
  assert.deepEqual(working(derive(d, s, [{ info: { ...info, state: { status: 3, waitingFor: 1, waitingText: "MCP servers" } } }])), [false]);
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
  // An action's answer reaches the client that ran it (/session typed).
  const said = d.replyOf(fromJson(SessionMessageSchema, { prompt: { requestId: "m7", text: "/session" } }), create(SessionReplySchema, { body: { case: "accepted", value: { text: "File: x" } } }));
  assert.ok(said.body.case === "accepted" && said.body.value.requestId === "m7" && said.body.value.text === "File: x");
});

test("the history from pircd's copy, at the seq the client goes on from", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 500n);
  const s = state({ ...(START as object), entries: [user("u1", "", "fix it", { idempotencyKey: "v1:p1" }), call("x1", "u1"), result("x1r", "x1", "x1", "ok"), agent("a1", "x1r", "done")], leaf: "a1" });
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
  m.adapterFrame(a, fromJson(PiFrameSchema, { snapshot: { sessionId: "s1", state: { entries: [user("u7", "", "run the tests", { idempotencyKey: "kp5", client: "0102030405060708" })], leaf: "u7" } } }));
  const key = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  let reply: unknown;
  m.sessionCommand("cc-1", "s1", fromJson((await import("@pirc/protocol/v2")).SessionCommandSchema, { idempotencyKey: "kp5", prompt: { text: "run the tests" } }), { key, name: "0102030405060708", done: (r) => (reply = r) });
  assert.equal(sent.length, 0, "not passed to the adapter again");
  assert.ok((reply as { body: { case: string; value: { entryId: string } } }).body.case === "accepted" && (reply as { body: { value: { entryId: string } } }).body.value.entryId === "u7");
});

test("pircd holding only the latest of the path: today's history pages the rest from the adapter", async () => {
  const { ModelHost } = await import("../src/pircd/model.ts");
  const { PiFrameSchema } = await import("@pirc/protocol/local");
  const sent: { case: string; value: { id: bigint; upto: string; limit: number } }[] = [];
  const m = new ModelHost({ pircdVersion: "dev", computer: () => computer, log: () => {}, invalidCode: 4 });
  const a = { instance: "cc-1", send: (k: unknown) => void sent.push(k as (typeof sent)[0]) };
  m.adapterConnected(a);
  m.adapterFrame(a, fromJson(PiFrameSchema, { snapshot: { sessionId: "s1", state: { ...(START as object), entries: [agent("a10", "u1", "latest")], leaf: "a10" } } }));
  const s = m.state("cc-1", "s1")!;
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  d.start(s);
  const held = d.history(s, "h1", 200, "");
  assert.ok(held.body.case === "history" && held.body.value.truncated && held.body.value.items.length === 1, "pircd's copy alone says there is more");
  const page = m.older("cc-1", "s1", "u1", 200);
  const q = sent.find((x) => x.case === "historyRequest")!;
  assert.deepEqual([q.value.upto, q.value.limit], ["u1", 200]);
  m.adapterFrame(a, fromJson(PiFrameSchema, { historyPage: { id: String(q.value.id), page: { upto: "u1", entries: [user("u1", "", "first")], more: false } } }));
  const p = (await page)!;
  const { m: all } = d.historyOf(s, "h2", 200, "", [...p.entries, ...path(s, s.leaf).entries], p.more);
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
  derive(d, s, [{ appended: { entries: [user("u1", "", "hi")] } }, { live: { replies: [{ id: "m1", agent: {} }] } }]);
  derive(d, s, [{ replyText: { replyId: "m1", block: 0, kind: 1, text: "Hel" } }]);
  assert.deepEqual(historyOf(d, s, 200).items.map((i) => i.entryId), ["u1"]);
  assert.deepEqual(bodies(derive(d, s, [{ replyText: { replyId: "m1", block: 0, kind: 1, text: "lo" } }])), ["assistantDelta"]);
  const end = derive(d, s, [{ appended: { entries: [agent("m1", "u1", "Hello")], live: {} } }]);
  assert.deepEqual(bodies(end).slice(0, 1), ["item"]);
});

test("catching up after a tool call seen running gives its result", () => {
  const s = state(START);
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  d.start(s);
  derive(d, s, [{ appended: { entries: [call("t1", "")], live: { tools: { t1: { status: 2 } } } } }]);
  derive(d, s, [{ appended: { entries: [result("t1r", "t1", "t1", "done")], live: {} } }]);
  const h = historyOf(d, s, 200, "t1");
  assert.equal(h.fromEntry, true);
  assert.deepEqual(h.items.map((i) => i.entryId), ["t1r"]);
});

// A path of `n` entries made by `make(i, parent)`.
const chain = (n: number, make: (i: number, parent: string) => { id: string }) => {
  const out: { id: string }[] = [];
  for (let i = 0; i < n; i++) out.push(make(i, out.at(-1)?.id ?? ""));
  return out;
};

test("more than the limit after the client's entry: the latest, replacing what it has", () => {
  const entries = chain(10, (i, parent) => user(`u${i + 1}`, parent, `p${i + 1}`));
  const s = state({ ...(START as object), entries, leaf: "u10" });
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
  const entries = chain(100, (i, parent) => result(`t${i + 1}`, parent, `c${i + 1}`, "x".repeat(20000)));
  const s = state({ ...(START as object), entries, leaf: "t100" });
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  d.start(s);
  const t = d.translate(hreq(200), s);
  assert.ok(t.kind === "reply" && t.reply.body.case === "history");
  assert.ok(toBinary(SessionMessageSchema, t.reply).length <= (1 << 20) - 1024);
  assert.equal(t.reply.body.value.truncated, true);
  assert.equal(t.reply.body.value.items.at(-1)?.entryId, "t100");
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

  // A v2 client's launch names the session to open beside; none, the newest.
  const v2 = await svc.request(create(ComputerRequestSchema, { idempotencyKey: "k2", body: { case: "launch", value: { agent: "pi", folder: "/tmp", beside: "pi-1" } } }), "client");
  assert.ok(v2.$typeName === "pirc.v2alpha1.ComputerReply" && v2.body.case === "launched" && v2.body.value.launchId === "RANDOM");
  assert.deepEqual([launched[1]?.launchId, launched[1]?.beside], ["RANDOM", "pi-1"]);
  await svc.request(create(ComputerRequestSchema, { idempotencyKey: "k3", body: { case: "launch", value: { agent: "pi", folder: "/tmp" } } }), "client");
  assert.equal(launched[2]?.beside, undefined);
});

test("pictures: a prompt's inline images and a tool's, as today's images, left out when too big for the frame", () => {
  const s = state(START);
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 64 * 1024 }, 0n);
  d.start(s);
  const png = Buffer.from("png-bytes").toString("base64");
  const big = Buffer.alloc(100 * 1024).toString("base64");
  const out = derive(d, s, [
    { appended: { entries: [user("u1", "", "look", { attachments: [{ name: "a.png", mediaType: "image/png", size: "9", inline: png }, { name: "notes.txt", mediaType: "text/plain", size: "5", ref: "r1" }] })] } },
    { appended: { entries: [call("t1", "u1", "screenshot"), result("t1r", "t1", "t1", "ok", { images: [{ name: "s.png", mediaType: "image/png", size: "102400", inline: big }] })] } },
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

test("an old client's prompt goes as typed, '/name args' included: the session resolves it", () => {
  const s = state({ ...(START as object), commands: { commands: [{ name: "review", kind: 6 }, { name: "login", kind: 1, atComputer: true }] } });
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const prompt = (text: string) => {
    const t = d.translate(create(SessionMessageSchema, { body: { case: "prompt", value: { requestId: "r", text } } }), s);
    assert.ok(t.kind === "command" && t.command.body.case === "prompt");
    return [t.command.body.value.command, t.command.body.value.text];
  };
  for (const text of ["/review the diff\nand the tests", "/login", "/etc/hosts is broken", "hello"]) assert.deepEqual(prompt(text), ["", text]);
});

test("a file edit's patches as today's diff", () => {
  const s = state(START);
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  d.start(s);
  const out = derive(d, s, [{ appended: { entries: [call("t1", "", "edit"), result("t1r", "t1", "t1", "ok", { changes: [{ path: "a.ts", kind: 3, patch: "--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-x\n+y" }, { path: "b.ts", kind: 3 }] })] } }]);
  const r = out.flatMap((m) => (m.body.case === "event" && m.body.value.body.case === "item" ? [m.body.value.body.value.body] : [])).find((b) => b.case === "toolResult");
  assert.ok(r?.case === "toolResult");
  assert.equal(r.value.diff, "--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-x\n+y");
});

test("a tool's progress comes before its result in one batch, cut to the frame; text to no live reply is no delta", () => {
  const s = state(START);
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 64 * 1024 }, 0n);
  d.start(s);
  const out = derive(d, s, [
    { appended: { entries: [call("t", "")], live: { tools: { t: { status: 2 } } } } },
    { live: { tools: { t: { status: 2, output: "y".repeat(100_000) } } } },
    { appended: { entries: [result("tr", "t", "t", "done")], live: {} } },
  ]);
  const kinds = out.map((m) => (m.body.case === "event" ? (m.body.value.body.case === "item" ? m.body.value.body.value.body.case : m.body.value.body.case) : ""));
  assert.deepEqual(kinds.filter((k) => k !== "workingChanged" && k !== "announcement"), ["toolCall", "toolProgress", "toolResult"]);
  const p = out.find((m) => m.body.case === "event" && m.body.value.body.case === "toolProgress")!;
  assert.ok(p.body.case === "event" && p.body.value.body.case === "toolProgress" && p.body.value.body.value.text.length < 20_000);
  assert.deepEqual(seqs(out), out.map((_, i) => BigInt(i + 1)));
  assert.deepEqual(bodies(derive(d, s, [{ replyText: { replyId: "t", block: 0, text: "stray" } }])), []);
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

test("the adapter sending the session whole again: a branch change to its leaf, its live reply's deltas go on", () => {
  const s = state(START);
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  d.start(s);
  derive(d, s, [{ appended: { entries: [user("u1", "")] } }]);
  const again = state({ ...(START as object), entries: [user("u1", "")], leaf: "u1", live: { replies: [{ id: "r", agent: { blocks: [{ kind: 1, text: "So" }] } }] } });
  assert.deepEqual(short(d.resynced(again)), ["branch u1"]);
  assert.deepEqual(short(derive(d, again, [{ replyText: { replyId: "r", block: 0, text: " far" } }])), ["delta r  far"]);
});

test("a session's announcement offers v2 only where it is offered and its frames fit", () => {
  const s = state(START);
  const models = (ctx: { budget: () => number; v2?: () => boolean }) => new Derivation("cc-1", "s1", { computer: () => computer, ...ctx }, 0n).announcement(s).models;
  assert.deepEqual(models({ budget: () => 1 << 20 }), [2]);
  assert.deepEqual(models({ budget: () => 1 << 20, v2: () => false }), []);
  assert.deepEqual(models({ budget: () => 60 * 1024 }), []);
});

test("today's Reload is offered for either agent's own reload, and runs the one the session has", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const s = state(START);
  assert.ok(!d.announcement(s).requests.includes("reload"));
  s.actions!.actions.push(fromJson(ActionSchema, { id: "claude-code/reload", available: true }));
  assert.ok(d.announcement(s).requests.includes("reload"));
  const t = d.translate(fromJson(SessionMessageSchema, { reload: { requestId: "r1" } }), s);
  assert.ok(t.kind === "command" && t.command.body.case === "action" && t.command.body.value.id === "claude-code/reload");
});

test("stats: the session's tokens and cost, as today's Stats has them", () => {
  const s = state({ ...(START as object), usage: { contextTokens: "40", contextWindow: "1000", cost: 0.25, inputTokens: "13", outputTokens: "7", cacheReadTokens: "100", cacheWriteTokens: "5" } } as JsonValue);
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const t = d.translate(create(SessionMessageSchema, { body: { case: "statsRequest", value: { requestId: "s1" } } }), s);
  assert.ok(t.kind === "reply" && t.reply.body.case === "stats");
  const v = t.reply.body.value;
  assert.deepEqual([v.total?.inputTokens, v.total?.outputTokens, v.total?.cacheReadTokens, v.total?.cacheWriteTokens, v.total?.cost], [13n, 7n, 100n, 5n, 0.25]);
  assert.equal(v.contextTokens, 40n);
});

test("an action not offered now: busy while the agent works, else invalid, with its reason", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const ask = (status: number) => {
    const s = state(START);
    s.info!.state = { ...(s.info!.state ?? {}), status } as never;
    const t = d.translate(create(SessionMessageSchema, { body: { case: "compact", value: { requestId: `c${status}` } } }), s);
    assert.ok(t.kind === "reply" && t.reply.body.case === "error");
    return [t.reply.body.value.code, t.reply.body.value.message];
  };
  assert.deepEqual(ask(2), [ErrorCode.BUSY, "nothing to compact"]);
  assert.deepEqual(ask(1), [ErrorCode.INVALID, "nothing to compact"]);
});

test("a refusal's code, as today's", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const m = create(SessionMessageSchema, { body: { case: "compact", value: { requestId: "c1" } } });
  const code = (c: number) => {
    const r = d.replyOf(m, create(SessionReplySchema, { body: { case: "rejection", value: { code: c, message: "no" } } }));
    return r.body.case === "error" ? r.body.value.code : undefined;
  };
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map(code), [ErrorCode.INVALID, ErrorCode.BUSY, ErrorCode.TIMEOUT, ErrorCode.SESSION_GONE, ErrorCode.PI_FAILED, ErrorCode.CONFLICT, ErrorCode.RATE_LIMITED, ErrorCode.INVALID]);
});

test("entries written where the session went back to (a summary of the branch left) are a branch change, after them", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const s = state(START);
  d.start(s);
  d.changed(s);
  derive(d, s, TURN);
  const summary = { id: "b1", parent: "u1", branchSummary: { summary: "what was left" } };
  const out = short(derive(d, s, [{ appended: { entries: [summary], leaf: "b1" } }]));
  assert.equal(out.at(-1), "branch b1");
  // Going on from there is no change.
  assert.deepEqual(short(derive(d, s, [{ appended: { entries: [user("u9", "b1", "next")], leaf: "u9" } }])), ["userMessage u9"]);
});

test("a questionnaire's answer: each question's options, text and note, and the note for them all", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const s = state({
    ...(START as object),
    requests: [{ id: "r1", title: "Choose", revision: 1, form: { questions: [
      { id: "c", kind: 4, header: "Caching", options: [{ id: "o0", label: "In memory" }, { id: "o1", label: "Redis" }] },
      { id: "t", kind: 5, header: "Tests", options: [{ id: "o0", label: "Unit" }, { id: "o1", label: "Integration" }] },
    ] } }],
  });
  const q = d.announcement(s).questions[0]!;
  const t = d.translate(fromJson(SessionMessageSchema, { requestId: "a1", answer: { questionId: q.id, note: "keep it small", questionnaire: { replies: [{ options: [1], note: "we run redis" }, { options: [0, 1], text: "and e2e" }] } } }), s);
  assert.ok(t.kind === "command" && t.command.body.case === "answer");
  const a = t.command.body.value;
  assert.equal(a.note, "keep it small");
  assert.deepEqual(a.fields.map((f) => [f.questionId, f.optionIds, f.text, f.note]), [["c", ["o1"], "", "we run redis"], ["t", ["o0", "o1"], "and e2e", ""]]);
});

test("pinning and hiding: the session's place and hiding announced, and an old client's set_pinned and set_hidden as the agent's actions", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const s = state(START);
  let a = d.announcement(s);
  assert.deepEqual([a.pinned, a.hidden, a.requests.includes("set_pinned"), a.requests.includes("set_hidden")], [0, false, false, false], "an agent without them offers neither");
  s.info!.pinned = 1700000000000.5;
  s.info!.hidden = true;
  s.actions!.actions.push(...["pin", "unpin", "hide", "unhide"].map((id) => fromJson(ActionSchema, { id, available: true })));
  a = d.announcement(s);
  assert.deepEqual([a.pinned, a.hidden, a.requests.includes("set_pinned"), a.requests.includes("set_hidden")], [1700000000000.5, true, true, true]);
  const run = (m: JsonValue) => {
    const t = d.translate(fromJson(SessionMessageSchema, m), s);
    assert.ok(t.kind === "command" && t.command.body.case === "action");
    return [t.command.body.value.id, t.command.body.value.pinned];
  };
  assert.deepEqual(run({ setPinned: { requestId: "p1", pinned: 12.5 } }), ["pin", 12.5]);
  assert.deepEqual(run({ setPinned: { requestId: "p2" } }), ["unpin", 0], "0 unpins, with no place");
  assert.deepEqual(run({ setHidden: { requestId: "h1", hidden: true } }), ["hide", 0]);
  assert.deepEqual(run({ setHidden: { requestId: "h2" } }), ["unhide", 0]);
  // Only one of each pair offered (as pi words it): the other is refused, as for mute.
  s.actions!.actions = s.actions!.actions.filter((x) => x.id !== "unhide");
  const t = d.translate(fromJson(SessionMessageSchema, { setHidden: { requestId: "h3" } }), s);
  assert.ok(t.kind === "reply" && t.reply.body.case === "error" && t.reply.body.value.code === ErrorCode.INVALID);
});

test("commands: an old app's list holds only what runs as itself; `all` gives every command with how it runs", () => {
  const d = new Derivation("cc-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const s = state(START);
  s.commands = fromJson(CommandsSchema, {
    commands: [
      { name: "review", description: "a skill", kind: 3, argumentHint: "<what>" },
      { name: "compact", description: "compact", kind: 1, action: "compact" },
      { name: "login", description: "log in", kind: 1, atComputer: true },
      { name: "model", description: "model", kind: 1, setting: "model" },
    ],
  });
  s.actions!.actions = [...s.actions!.actions.filter((a) => a.id !== "compact"), fromJson(ActionSchema, { id: "compact", available: true, takes: [2] })];
  const list = (all: boolean) => {
    const t = d.translate(fromJson(SessionMessageSchema, { listCommands: { requestId: "c1", all } }), s);
    assert.ok(t.kind === "reply" && t.reply.body.case === "commands");
    return t.reply.body.value.commands.map((c) => [c.name, c.argumentHint, c.atComputer, c.action, [...c.takes], c.kind, c.setting]);
  };
  assert.deepEqual(list(false), [["review", "", false, "", [], 0, ""]], "no action, setting or computer, and no new fields");
  assert.deepEqual(list(true), [
    ["review", "<what>", false, "", [], 3, ""],
    ["compact", "", false, "compact", [2], 1, ""],
    ["login", "", true, "", [], 1, ""],
    ["model", "", false, "", [], 1, "model"],
  ]);
});

test("an agent's notices (pi's notify) are notifications in the conversation at the moment shown, each sent once; one with no time stays out", () => {
  const d = new Derivation("pi-1", "s1", { computer: () => computer, budget: () => 1 << 20 }, 0n);
  const at = (id: string, parent: string, ms: number) => ({ ...user(id, parent), at: String(ms) });
  const s = state({ ...(START as object), entries: [at("u1", "", 1000), at("u2", "u1", 3000)], leaf: "u2", panels: { notices: [{ id: "old", severity: 1, text: "before", at: "500" }] } });
  d.start(s);
  // Held at the start: not sent again live.
  const panels = (notices: JsonValue[]): JsonValue => ({ panels: { notices } });
  const n1 = { id: "n1", severity: 1, text: "forum: 3 members", at: "2000" };
  const bare = { id: "bare", severity: 2, text: "no time" };
  const live = derive(d, s, [panels([{ id: "old", severity: 1, text: "before", at: "500" }, n1, bare])]);
  const notes = live.flatMap((m) => (m.body.case === "event" && m.body.value.body.case === "item" && m.body.value.body.value.body.case === "notification" ? [m.body.value.body.value.body.value] : []));
  assert.deepEqual(notes.map((n) => [n.id, n.text]), [["n1", "forum: 3 members"]]);
  assert.deepEqual(derive(d, s, [panels([n1, bare])]).filter((m) => m.body.case === "event" && m.body.value.body.case === "item"), []);
  // The history: each notice after the entries before its time.
  const h = d.history(s, "h1", 0, "");
  assert.ok(h.body.case === "history");
  assert.deepEqual(
    h.body.value.items.map((i) => (i.body.case === "notification" ? `note ${i.body.value.id}` : i.entryId)),
    ["u1", "note n1", "u2"],
  );
});
