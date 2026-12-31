// A Codex session on the session model, driven by the app server's messages
// as Codex 0.180 sends them.
import { create } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { test } from "node:test";
import { conversation, emptyState, reduce, SessionCommandSchema, type Entry, type SessionEvent, type SessionState } from "@pirc/protocol/session";
import { create as createPlace } from "@bufbuild/protobuf";
import { PlaceSchema, StopReason, type Place } from "@pirc/protocol";
import { CodexSession, pastOf, type Model } from "../src/codex/model.ts";
import { itemOf } from "../src/pircd/logderive.ts";


const MODELS: Model[] = [
  { provider: "openai", id: "gpt-6.3-astra", name: "GPT-6.3 Astra", reasoning: true, contextWindow: 400_000, input: ["text", "image"], efforts: ["low", "medium", "high"] },
  { provider: "openai", id: "gpt-6.2-sol", name: "GPT-6.2 Sol", reasoning: true, contextWindow: 400_000, input: ["text"] },
];

const T = "thr-1";

function find(s: SessionState, end: string): Entry | undefined {
  return s.entries.find((e) => e.id.endsWith(end));
}

function rig(turns: unknown[] = [], place?: () => Place | undefined) {
  const sent: SessionEvent[] = [];
  const rpcs: [string, any][] = [];
  const answers: [number | string, unknown][] = [];
  let t = 1_800_000_000_000;
  const marks = new Map<string, unknown>();
  const c = new CodexSession({
    version: "1.2.3",
    emit: (b) => sent.push(...b),
    rpc: async (method, params) => (rpcs.push([method, params]), {}),
    respond: (id, result) => answers.push([id, result]),
    savePhoto: (_s, _d, m) => `/tmp/photo.${m.split("/")[1]}`,
    marks: { read: (id) => marks.get(id) as never, write: (id, m) => void marks.set(id, m) },
    place,
    now: () => (t += 7),
  });
  c.start(T, { model: "gpt-6.3-astra", reasoningEffort: "medium", cwd: "/w", thread: { id: T, cwd: "/w", name: "Fix the build", turns } }, MODELS);
  const n = (method: string, params: object) => c.onNotification(method, { threadId: T, ...params });
  const cmd = (body: any, key = "") => c.model.command(create(SessionCommandSchema, { idempotencyKey: key, body }), "phone");
  const flush = () => {
    c.model.flush();
    return reduce(emptyState(), sent);
  };
  return { c, n, cmd, flush, rpcs, answers, marks, sent };
}

test("Rewind: Codex's thread/revert before the prompt's turn; the log moves back to before it, its words in the composer; a reply is refused", async () => {
  const { cmd, flush, rpcs } = rig([
    { id: "turn-a", status: "completed", items: [{ type: "userMessage", id: "i1", content: [{ type: "text", text: "one" }] }, { type: "agentMessage", id: "i2", text: "One." }] },
    { id: "turn-b", status: "completed", items: [{ type: "userMessage", id: "i3", content: [{ type: "text", text: "two" }] }, { type: "agentMessage", id: "i4", text: "Two." }] },
  ]);
  const entries = () => conversation(flush()).entries;
  const reply = entries().find((e) => e.kind.case === "agent")!;
  assert.equal((await cmd({ case: "action", value: { id: "rewind", entryId: reply.id } })).body.case, "rejection");
  const two = entries().find((e) => e.kind.case === "user" && e.kind.value.text === "two")!;
  assert.equal((await cmd({ case: "action", value: { id: "rewind", entryId: two.id } })).body.case, "accepted");
  assert.deepEqual(rpcs.at(-1), ["thread/revert", { threadId: T, beforeTurnId: "turn-b" }]);
  assert.deepEqual(entries().map((e) => e.kind.case === "user" || e.kind.case === "agent" ? (e.kind.case === "user" ? e.kind.value.text : e.kind.value.blocks[0]?.text) : ""), ["one", "One."]);
});

test("Copy last reply: a client that asks gets the latest reply's text; with none, it is refused", async () => {
  const copy = async (cmd: (b: any) => Promise<any>) => {
    const r = await cmd({ case: "action", value: { id: "copy" } });
    return r.body.case === "accepted" ? r.body.value.text : `refused ${r.body.case}`;
  };
  const none = rig();
  assert.match(await copy(none.cmd), /^refused/);
  const some = rig([{ id: "turn-a", status: "completed", items: [
    { type: "userMessage", id: "i1", content: [{ type: "text", text: "list the files" }] },
    { type: "agentMessage", id: "i2", text: "Two files." },
  ] }]);
  assert.equal(await copy(some.cmd), "Two files.");
});

test("the session as resumed: its info, settings and history from the thread's turns", () => {
  const { flush } = rig([
    {
      id: "turn-a", status: "completed", items: [
        { type: "userMessage", id: "i1", content: [{ type: "text", text: "list the files" }], startedAtMs: 1_700_000_000_000 },
        { type: "reasoning", id: "i2", summary: ["Looking around"] },
        { type: "commandExecution", id: "i3", command: "ls", cwd: "/w", status: "completed", exitCode: 0, aggregatedOutput: "a\nb" },
        { type: "agentMessage", id: "i4", text: "Two files." },
      ],
    },
  ]);
  const s = flush();
  assert.equal(s.info?.agent?.id, "codex");
  assert.equal(s.info?.name, "Fix the build");
  assert.equal(s.info?.folder, "/w");
  assert.equal(s.info?.pastId, T);
  assert.equal(s.info?.modelLabel, "GPT-6.3 Astra");
  const set = s.settings?.settings ?? [];
  assert.deepEqual(set.map((x) => [x.id, x.current]), [["model", "gpt-6.3-astra"], ["effort", "medium"], ["mode", ""]]);
  assert.deepEqual(set[1].values.map((v) => v.id), ["low", "medium", "high"]);
  assert.deepEqual(
    s.entries.map((e) => e.kind.case),
    ["user", "agent", "call", "result", "agent"],
  );
  const callE = s.entries[2];
  assert.ok(callE.kind.case === "call");
  assert.deepEqual([callE.kind.value.name, callE.kind.value.kind, callE.kind.value.summary], ["shell", 6, "ls"]);
  const r = s.entries[3];
  assert.ok(r.kind.case === "result");
  assert.deepEqual([r.kind.value.status, r.kind.value.output, r.kind.value.exitCode], [3, "a\nb", 0]);
  assert.equal(conversation(s).entries.length, 5);
  assert.equal(s.entries[0].at, 1_700_000_000_000n);
  assert.equal(s.info?.state?.status, 1);
});

test("a turn live: the prompt from here carries its client, the reply streams then is written, a command runs and ends", async () => {
  const { n, cmd, flush, rpcs } = rig();
  const rep = await cmd({ case: "prompt", value: { text: "run the tests" } }, "k1");
  assert.equal(rep.body.case, "accepted");
  assert.deepEqual(rpcs.at(-1), ["turn/start", { threadId: T, input: [{ type: "text", text: "run the tests", text_elements: [] }], model: "gpt-6.3-astra", effort: "medium" }]);
  n("turn/started", { turn: { id: "turn-1" } });
  n("item/completed", { item: { type: "userMessage", id: "u1", content: [{ type: "text", text: "run the tests" }] } });
  let s = flush();
  assert.equal(s.info?.state?.status, 2);
  const u = s.entries.at(-1)!;
  assert.ok(u.kind.case === "user");
  assert.deepEqual([u.kind.value.text, u.kind.value.from, u.kind.value.client, u.kind.value.idempotencyKey], ["run the tests", 2, "phone", "k1"]);
  n("item/agentMessage/delta", { itemId: "m1", delta: "Run" });
  n("item/agentMessage/delta", { itemId: "m1", delta: "ning." });
  s = flush();
  assert.equal(s.live?.replies[0]?.kind.case === "agent" && s.live.replies[0].kind.value.blocks[0]?.text, "Running.");
  n("item/completed", { item: { type: "agentMessage", id: "m1", text: "Running." } });
  n("item/started", { item: { type: "commandExecution", id: "x1", command: "npm test", cwd: "/w", status: "inProgress" } });
  n("item/commandExecution/outputDelta", { itemId: "x1", delta: "ok 1\n" });
  s = flush();
  assert.equal(s.live?.replies.length, 0);
  const live = Object.values(s.live?.tools ?? {})[0];
  assert.equal(live?.output, "ok 1\n");
  n("item/completed", { item: { type: "commandExecution", id: "x1", command: "npm test", status: "failed", exitCode: 1, aggregatedOutput: "ok 1\nnot ok 2\n" } });
  n("turn/completed", { turn: { id: "turn-1", status: "completed" } });
  s = flush();
  assert.deepEqual(s.entries.map((e) => e.kind.case), ["user", "agent", "call", "result"]);
  const r = find(s, ".c.x1:r");
  assert.ok(r?.kind.case === "result");
  assert.deepEqual([r.kind.value.status, r.kind.value.exitCode], [4, 1]);
  assert.equal(Object.keys(s.live?.tools ?? {}).length, 0);
  assert.equal(s.info?.state?.status, 1);
  assert.equal(s.info?.latest?.text, "Running.");
  // Every entry of the turn is in it.
  assert.deepEqual(new Set(s.entries.map((e) => e.turnId)), new Set(["t.turn-1"]));
});

test("a prompt while a turn runs steers it, or is refused unless sent to steer", async () => {
  const { n, cmd, rpcs } = rig();
  n("turn/started", { turn: { id: "turn-1" } });
  const busy = await cmd({ case: "prompt", value: { text: "and docs", delivery: 1 } });
  assert.equal(busy.body.case, "rejection");
  const ok = await cmd({ case: "prompt", value: { text: "and docs", delivery: 2 } });
  assert.equal(ok.body.case, "accepted");
  assert.deepEqual(rpcs.at(-1), ["turn/steer", { threadId: T, expectedTurnId: "turn-1", input: [{ type: "text", text: "and docs", text_elements: [] }] }]);
});

test("a command's approval: Codex's choices, the answer from here as its decision, closed when Codex says it took it", async () => {
  const { c, cmd, flush, answers, sent } = rig();
  c.onRequest(7, "item/commandExecution/requestApproval", { threadId: T, itemId: "x1", command: "rm -rf build", cwd: "/w", reason: "Clear the old build", proposedExecpolicyAmendment: ["rm", "-rf"] });
  let s = flush();
  const r = s.requests[0];
  assert.ok(r?.kind.case === "permission");
  assert.deepEqual([r.kind.value.target, r.kind.value.folder, r.kind.value.reason], ["rm -rf build", "/w", "Clear the old build"]);
  assert.deepEqual(r.kind.value.options.map((o) => [o.id, o.kind]), [["yes", 1], ["session", 2], ["rule", 3], ["no", 4], ["stop", 6]]);
  assert.equal(s.info?.state?.status, 3);
  const rep = await cmd({ case: "answer", value: { requestId: "7", revision: r.revision, optionId: "rule" } });
  assert.equal(rep.body.case, "accepted");
  assert.deepEqual(answers, [[7, { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["rm", "-rf"] } } }]]);
  c.onNotification("serverRequest/resolved", { threadId: T, requestId: 7 });
  s = flush();
  assert.equal(s.requests.length, 0);
  const closed = sent.flatMap((e) => (e.body.case === "requestClosed" ? [e.body.value] : []));
  assert.deepEqual(closed.map((x) => [x.requestId, x.outcome, x.answeredBy]), [["7", 1, "phone"]]);
  assert.equal(s.info?.state?.status, 1);
});

test("a request answered at the terminal closes as answered there", () => {
  const { c, flush, sent } = rig();
  c.onRequest("r1", "item/fileChange/requestApproval", { threadId: T, itemId: "f1" });
  assert.equal(flush().requests.length, 1);
  c.onNotification("serverRequest/resolved", { threadId: T, requestId: "r1" });
  assert.equal(flush().requests.length, 0);
  assert.deepEqual(sent.flatMap((e) => (e.body.case === "requestClosed" ? [e.body.value.outcome] : [])), [2]);
});

test("a file change's approval shows its changes", () => {
  const { c, n, flush } = rig();
  n("item/started", { item: { type: "fileChange", id: "f1", status: "inProgress", changes: [{ path: "/w/a.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-a\n+b\n" }] } });
  c.onRequest(3, "item/fileChange/requestApproval", { threadId: T, itemId: "f1" });
  const r = flush().requests[0];
  assert.ok(r?.kind.case === "permission");
  assert.equal(r.kind.value.subject, 2);
  assert.deepEqual(r.kind.value.changes.map((x) => [x.path, x.kind, x.added, x.removed]), [["/w/a.ts", 3, 1, 1]]);
});

test("Codex's questions as one form, answered together; another session's request is not this one's", async () => {
  const { c, cmd, flush, answers } = rig();
  c.onRequest(9, "item/tool/requestUserInput", { threadId: "someone-else", questions: [] });
  assert.equal(flush().requests.length, 0);
  c.onRequest(4, "item/tool/requestUserInput", { threadId: T, questions: [
    { id: "a", header: "Scope", question: "Which part?", options: [{ label: "Web", description: "" }, { label: "App", description: "" }] },
    { id: "b", header: "", question: "Anything else?", options: null },
  ] });
  const r = flush().requests[0];
  assert.ok(r?.kind.case === "form");
  assert.deepEqual(r.kind.value.questions.map((q) => [q.id, q.kind]), [["q0", 4], ["q1", 1]]);
  const rep = await cmd({ case: "answer", value: { requestId: "4", revision: r.revision, fields: [{ questionId: "q0", optionIds: ["o1"] }, { questionId: "q1", text: "no" }] } });
  assert.equal(rep.body.case, "accepted");
  assert.deepEqual(answers, [[4, { answers: { a: { answers: ["App"] }, b: { answers: ["no"] } } }]]);
});

test("stop interrupts the turn; the turn ends as stopped, its call cancelled", async () => {
  const { n, cmd, flush, rpcs } = rig();
  n("turn/started", { turn: { id: "turn-1" } });
  n("item/started", { item: { type: "commandExecution", id: "x1", command: "sleep 60", status: "inProgress" } });
  const rep = await cmd({ case: "action", value: { id: "stop" } });
  assert.equal(rep.body.case, "accepted");
  assert.deepEqual(rpcs.at(-1), ["turn/interrupt", { threadId: T, turnId: "turn-1" }]);
  n("turn/completed", { turn: { id: "turn-1", status: "interrupted" } });
  const s = flush();
  const r = find(s, ".c.x1:r");
  assert.ok(r?.kind.case === "result");
  assert.equal(r.kind.value.status, 5);
  assert.deepEqual([s.info?.state?.status, s.info?.state?.stopReason], [1, 2]);
});

test("model and effort are taken with the next turn; marks are kept", async () => {
  const { cmd, flush, rpcs, marks } = rig();
  assert.equal((await cmd({ case: "setSetting", value: { id: "model", value: "gpt-6.2-sol" } })).body.case, "accepted");
  assert.equal((await cmd({ case: "setSetting", value: { id: "effort", value: "high" } })).body.case, "accepted");
  await cmd({ case: "prompt", value: { text: "go" } });
  assert.deepEqual(rpcs.at(-1)?.[1].model, "gpt-6.2-sol");
  assert.deepEqual(rpcs.at(-1)?.[1].effort, "high");
  assert.equal(flush().info?.modelLabel, "GPT-6.2 Sol");
  await cmd({ case: "action", value: { id: "pin", pinned: 5 } });
  assert.deepEqual(marks.get(T), { muted: false, pinned: 5, hidden: false });
  assert.equal(flush().info?.pinned, 5);
});

const LIMIT = "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 9:52 AM.";

test("a failed turn says why: Codex's words end the turn in the conversation, as the terminal shows them", () => {
  const { n, flush } = rig();
  // As Codex 0.180 sends a usage limit: the error, then the turn's end.
  n("turn/started", { turn: { id: "turn-1" } });
  n("item/completed", { item: { type: "userMessage", id: "u1", content: [{ type: "text", text: "go on" }] } });
  n("error", { turnId: "turn-1", willRetry: false, error: { message: LIMIT, codexErrorInfo: "usageLimitExceeded" } });
  n("turn/completed", { turn: { id: "turn-1", status: "failed", error: { message: LIMIT, codexErrorInfo: "usageLimitExceeded" } } });
  const s = flush();
  assert.deepEqual([s.info?.state?.stopReason, s.info?.state?.error], [3, LIMIT]);
  assert.deepEqual(s.entries.map((e) => e.kind.case), ["user", "agent"], "the error once, not also as a warning");
  const e = s.entries[1];
  assert.ok(e.kind.case === "agent");
  assert.deepEqual([e.kind.value.blocks.length, e.kind.value.stopReason, e.kind.value.error, e.turnId], [0, 5, LIMIT, "t.turn-1"]);
  // As today's clients get it: a reply that failed, with Codex's words.
  const it = itemOf(e);
  assert.ok(it?.body?.case === "assistantMessage");
  assert.deepEqual([it.body.value.stopReason, it.body.value.errorMessage], [StopReason.ERROR, LIMIT]);
});

test("a turn that fails while its reply streams: the error is on that reply, and nowhere else", () => {
  const { n, flush } = rig();
  n("turn/started", { turn: { id: "turn-1" } });
  n("item/agentMessage/delta", { itemId: "m1", delta: "Half a" });
  n("turn/completed", { turn: { id: "turn-1", status: "failed", error: { message: "stream disconnected", additionalDetails: "after 5 tries" } } });
  const s = flush();
  assert.deepEqual(s.entries.map((e) => e.kind.case), ["agent"]);
  const e = s.entries[0];
  assert.ok(e.kind.case === "agent");
  assert.deepEqual([e.kind.value.blocks[0]?.text, e.kind.value.stopReason, e.kind.value.error], ["Half a", 5, "stream disconnected\n\nafter 5 tries"]);
});

test("the session as resumed: its history's last message is its latest, with the last time the history keeps", () => {
  const { flush } = rig([
    {
      id: "turn-a", status: "completed", items: [
        { type: "userMessage", id: "i1", content: [{ type: "text", text: "list the files" }], startedAtMs: 1_700_000_000_000 },
        { type: "agentMessage", id: "i2", text: "Two files." },
      ],
    },
  ]);
  const s = flush();
  assert.deepEqual([s.info?.latest?.from, s.info?.latest?.text, s.info?.latest?.at], [0, "Two files.", 1_700_000_000_000n]);
});

test("the session as resumed: a history ending on the person's message previews it as theirs", () => {
  const { flush } = rig([
    { id: "turn-a", status: "completed", items: [{ type: "agentMessage", id: "i1", text: "Done.", startedAtMs: 1_700_000_000_000 }] },
    { id: "turn-b", status: "interrupted", items: [{ type: "userMessage", id: "i2", content: [{ type: "text", text: "ship it" }], startedAtMs: 1_700_000_009_000 }] },
  ]);
  const s = flush();
  assert.deepEqual([s.info?.latest?.from, s.info?.latest?.text, s.info?.latest?.at], [1, "ship it", 1_700_000_009_000n]);
});

test("a failed turn in the history read again ends on Codex's words too", () => {
  const { flush } = rig([
    { id: "turn-a", status: "failed", completedAt: 1_700_000_100, error: { message: LIMIT }, items: [{ type: "userMessage", id: "i1", content: [{ type: "text", text: "go on" }], startedAtMs: 1_700_000_000_000 }] },
    { id: "turn-b", status: "failed", error: { message: "server overloaded" }, items: [{ type: "agentMessage", id: "i2", text: "Partly" }] },
    { id: "turn-c", status: "completed", items: [{ type: "agentMessage", id: "i3", text: "Done." }] },
  ]);
  const s = flush();
  const shown = s.entries.map((e) => (e.kind.case === "agent" ? [e.kind.value.blocks.map((b) => b.text).join(""), e.kind.value.stopReason, e.kind.value.error] : [e.kind.case]));
  assert.deepEqual(shown, [["user"], ["", 5, LIMIT], ["Partly", 5, "server overloaded"], ["Done.", 1, ""]]);
  assert.equal(s.entries[1].at, 1_700_000_100_000n);
});

test("an error Codex tries again after shows beside the session until the turn moves on, and is not in the conversation", () => {
  const { n, flush } = rig();
  n("turn/started", { turn: { id: "turn-1" } });
  n("error", { turnId: "turn-1", willRetry: true, error: { message: "Reconnecting... 1/5" } });
  n("error", { turnId: "turn-1", willRetry: true, error: { message: "Reconnecting... 2/5" } });
  let s = flush();
  assert.deepEqual(s.panels?.statuses.map((x) => [x.key, x.text]), [["codex", "Codex: Reconnecting... 2/5"]]);
  assert.equal(s.entries.length, 0);
  assert.equal(s.info?.state?.status, 2, "still working");
  n("item/agentMessage/delta", { itemId: "m1", delta: "Back." });
  s = flush();
  assert.deepEqual(s.panels?.statuses ?? [], []);
  // Gone too when the turn ends without a word more.
  n("error", { turnId: "turn-1", willRetry: true, error: { message: "Reconnecting... 1/5" } });
  n("turn/completed", { turn: { id: "turn-1", status: "completed" } });
  assert.deepEqual(flush().panels?.statuses ?? [], []);
});

test("Codex's warnings are in the conversation once each, as the terminal prints them; another session's are not", () => {
  const { n, c, flush } = rig();
  c.onNotification("configWarning", { summary: "Unknown key `modle`", path: "/h/.codex/config.toml", details: "Did you mean `model`?" });
  c.onNotification("configWarning", { summary: "Unknown key `modle`", path: "/h/.codex/config.toml", details: "Did you mean `model`?" });
  c.onNotification("deprecationNotice", { summary: "`--full-auto` is deprecated" });
  c.onNotification("warning", { message: "Low disk space", threadId: null });
  c.onNotification("warning", { message: "Another session's", threadId: "thr-other" });
  n("mcpServer/startupStatus/updated", { name: "docs", status: "starting" });
  n("mcpServer/startupStatus/updated", { name: "docs", status: "failed", error: "spawn ENOENT" });
  n("turn/started", { turn: { id: "turn-1" } });
  n("guardianWarning", { message: "This command reads your SSH keys" });
  n("model/rerouted", { turnId: "turn-1", fromModel: "gpt-6.3-astra", toModel: "gpt-6.2-sol", reason: "highRiskCyberActivity" });
  const s = flush();
  const said = s.entries.map((e) => (e.kind.case === "custom" ? [e.kind.value.label, e.kind.value.markdown, e.turnId] : [e.kind.case]));
  assert.deepEqual(said, [
    ["Codex warning", "Unknown key `modle`\n\nIn /h/.codex/config.toml.\n\nDid you mean `model`?", ""],
    ["Codex warning", "`--full-auto` is deprecated", ""],
    ["Codex warning", "Low disk space", ""],
    ["Codex warning", "MCP server docs did not start: spawn ENOENT", ""],
    ["Codex warning", "This command reads your SSH keys", "t.turn-1"],
    ["Codex warning", "This turn moved from gpt-6.3-astra to gpt-6.2-sol: Codex judged it high-risk cyber activity.", "t.turn-1"],
  ]);
  assert.equal(itemOf(s.entries[0])?.body?.case, "extensionMessage");
});

test("the terminal's place is in the info, and a change of it follows", () => {
  let at: Place | undefined = createPlace(PlaceSchema, { kind: "rex", group: "agents", window: "fix-the-build", windowNumber: 16 });
  const r = rig([], () => at);
  assert.deepEqual([r.flush().info?.place?.group, r.flush().info?.place?.window], ["agents", "fix-the-build"]);
  at = createPlace(PlaceSchema, { kind: "rex", group: "agents", window: "renamed", windowNumber: 3 });
  r.c.placeChanged();
  assert.equal(r.flush().info?.place?.window, "renamed");
  at = undefined;
  r.c.placeChanged();
  assert.equal(r.flush().info?.place, undefined);
});

test("past sessions from Codex's thread list: newest first as listed, without this one, its cursor on", () => {
  const p = pastOf(
    {
      data: [
        { id: T, name: "This one", cwd: "/w", preview: "x", createdAt: 1, updatedAt: 2 },
        { id: "thr-2", name: "Fix the build", cwd: "/w", preview: "  the build fails\non CI", createdAt: 1_798_286_265, updatedAt: 1_798_290_767 },
        { id: "thr-3", name: null, cwd: "/v", preview: "x".repeat(300), createdAt: 1_798_000_000 },
        { id: "thr-4", ephemeral: true, cwd: "/w", createdAt: 5 },
      ],
      nextCursor: "c2",
    },
    T,
  );
  assert.equal(p.agent, "codex");
  assert.equal(p.next, "c2");
  assert.deepEqual(
    p.sessions!.map((s) => [s.id, s.title, s.folder, s.firstPrompt?.length, s.createdAt, s.modifiedAt]),
    [
      ["thr-2", "Fix the build", "/w", 15, 1_798_286_265_000n, 1_798_290_767_000n],
      ["thr-3", "", "/v", 200, 1_798_000_000_000n, 1_798_000_000_000n],
    ],
  );
  assert.equal(p.sessions![0]!.firstPrompt, "the build fails");
  assert.equal(pastOf({ data: [], nextCursor: null }).next, "");
});

test("a session's first turn, begun before it could be followed, is caught up as though live, and not written twice", async () => {
  const { c, n, cmd, flush } = rig();
  await cmd({ case: "prompt", value: { text: "run the tests" } }, "k1");
  c.catchUp([
    {
      id: "turn-1",
      status: "inProgress",
      items: [
        { type: "userMessage", id: "u1", content: [{ type: "text", text: "run the tests" }] },
        { type: "agentMessage", id: "m1", text: "Running." },
        { type: "commandExecution", id: "x1", command: "npm test", cwd: "/w", status: "inProgress" },
      ],
    },
  ]);
  let s = flush();
  assert.equal(s.info?.state?.status, 2);
  assert.deepEqual(s.entries.map((e) => e.kind.case), ["user", "agent", "call"]);
  const u = s.entries[0]!;
  assert.ok(u.kind.case === "user");
  assert.deepEqual([u.kind.value.client, u.kind.value.idempotencyKey], ["phone", "k1"]);
  assert.equal(Object.keys(s.live?.tools ?? {}).length, 1);
  // What Codex then gives live of the same items.
  n("item/completed", { item: { type: "agentMessage", id: "m1", text: "Running." } });
  n("item/completed", { item: { type: "commandExecution", id: "x1", command: "npm test", status: "completed", exitCode: 0, aggregatedOutput: "ok\n" } });
  n("turn/completed", { turn: { id: "turn-1", status: "completed" } });
  s = flush();
  assert.deepEqual(s.entries.map((e) => e.kind.case), ["user", "agent", "call", "result"]);
  assert.equal(s.info?.state?.status, 1);
  assert.deepEqual(new Set(s.entries.map((e) => e.turnId)), new Set(["t.turn-1"]));
});

test("a first turn already over when caught up ends the turn", () => {
  const { c, flush } = rig();
  c.catchUp([{ id: "turn-1", status: "completed", items: [{ type: "userMessage", id: "u1", content: [{ type: "text", text: "hi" }] }, { type: "agentMessage", id: "m1", text: "Hello." }] }]);
  const s = flush();
  assert.deepEqual(s.entries.map((e) => e.kind.case), ["user", "agent"]);
  assert.equal(s.info?.state?.status, 1);
  assert.equal(s.info?.latest?.text, "Hello.");
});

// Codex 0.180's request_user_input_async, as it came from a real session:
// the questions on the reply, the answer a message of the person's.
const ASKED = { type: "agentMessage", id: "call_44", text: "Which language should the script use?\n- Python\n- Go\n\nWhat greeting should the script print?", phase: "final_answer", delivery: "async", questions: [{ title: "Which language should the script use?", options: ["Python", "Go"] }, { title: "What greeting should the script print?", options: null }] };
const replyOf = (n: number, question: string, answer: string) => ({ type: "userMessage", id: `u${n}`, content: [{ type: "text", text: `<send_user_message_question_reply>\n[{"answer":${JSON.stringify(answer)},"question":${JSON.stringify(question)},"questionItemId":${JSON.stringify(JSON.stringify(["request_user_input_async", "call_44", n]))}}]\n</send_user_message_question_reply>`, text_elements: [] }] });

test("Codex's questions in its reply are a form; answered here, they go as the message Codex's terminal sends, and close when Codex has it", async () => {
  const { n, cmd, flush, rpcs } = rig();
  n("turn/started", { turn: { id: "turn-1" } });
  n("item/completed", { item: ASKED });
  let s = flush();
  const r = s.requests[0];
  assert.ok(r?.kind.case === "form");
  assert.deepEqual(r.kind.value.questions.map((q) => [q.text, q.kind, q.other, q.options.map((o) => o.label)]), [["Which language should the script use?", 4, true, ["Python", "Go"]], ["What greeting should the script print?", 1, true, []]]);
  assert.deepEqual([s.info?.state?.status, s.info?.state?.waitingFor], [3, 1]);
  const rep = await cmd({ case: "answer", value: { requestId: r.id, revision: r.revision, fields: [{ questionId: "q0", optionIds: ["o1"] }, { questionId: "q1", text: "Hi $you" }] } });
  assert.equal(rep.body.case, "accepted");
  const [method, params] = rpcs.at(-1)!;
  assert.equal(method, "turn/steer");
  const text = params.input[0].text as string;
  assert.equal(text, `<send_user_message_question_reply>\n[{"answer":"Go","question":"Which language should the script use?","questionItemId":"[\\"request_user_input_async\\",\\"call_44\\",0]"},{"answer":"Hi $you","question":"What greeting should the script print?","questionItemId":"[\\"request_user_input_async\\",\\"call_44\\",1]"}]\n</send_user_message_question_reply>`);
  // Still open until Codex has the message.
  assert.equal(flush().requests.length, 1);
  n("item/completed", { item: { type: "userMessage", id: "u9", content: [{ type: "text", text, text_elements: [] }] } });
  s = flush();
  assert.equal(s.requests.length, 0);
  const said = s.entries.filter((e) => e.kind.case === "user").at(-1);
  assert.ok(said?.kind.case === "user");
  assert.deepEqual([said.kind.value.text, said.kind.value.from, said.kind.value.client], ["> Which language should the script use?\n\nGo\n\n> What greeting should the script print?\n\nHi $you", 2, "phone"]);
});

test("Codex's questions answered at its terminal one at a time: the form keeps those left; a later turn or a stop takes them away", async () => {
  const { n, flush, rpcs } = rig();
  n("turn/started", { turn: { id: "turn-1" } });
  n("item/completed", { item: ASKED });
  n("item/completed", { item: replyOf(0, "Which language should the script use?", "Go") });
  let s = flush();
  assert.equal(s.requests.length, 1);
  const r = s.requests[0];
  assert.ok(r?.kind.case === "form");
  assert.deepEqual(r.kind.value.questions.map((q) => q.text), ["What greeting should the script print?"]);
  // The turn ends: they stay, for the person to answer.
  n("turn/completed", { turn: { id: "turn-1", status: "completed" } });
  assert.equal(flush().requests.length, 1);
  // A later turn that does not answer them leaves them.
  n("turn/started", { turn: { id: "turn-2" } });
  n("item/completed", { item: { type: "userMessage", id: "u5", content: [{ type: "text", text: "never mind" }] } });
  assert.equal(flush().requests.length, 0);
  // A turn stopped takes its own.
  n("item/completed", { item: { ...ASKED, id: "call_45" } });
  assert.equal(flush().requests.length, 1);
  n("turn/completed", { turn: { id: "turn-2", status: "interrupted" } });
  s = flush();
  assert.equal(s.requests.length, 0);
  assert.equal(rpcs.length, 0);
});

test("Codex's questions put aside here tell Codex nothing; those still open when the bridge comes are asked again, the answered ones not", async () => {
  const { cmd, flush, rpcs } = rig([
    { id: "turn-1", status: "completed", items: [{ type: "userMessage", id: "u1", content: [{ type: "text", text: "plan it" }] }, ASKED, replyOf(0, "Which language should the script use?", "Go")] },
  ]);
  const s = flush();
  assert.equal(s.entries.filter((e) => e.kind.case === "user").at(-1)?.kind.value && (s.entries.filter((e) => e.kind.case === "user").at(-1)!.kind.value as { text: string }).text, "> Which language should the script use?\n\nGo");
  const r = s.requests[0];
  assert.ok(r?.kind.case === "form");
  assert.deepEqual(r.kind.value.questions.map((q) => q.text), ["What greeting should the script print?"]);
  assert.equal((await cmd({ case: "answer", value: { requestId: r.id, revision: r.revision, dismiss: true } })).body.case, "accepted");
  assert.equal(flush().requests.length, 0);
  assert.equal(rpcs.length, 0);
});

test("Codex's plan mode: the plan is a reply, and when the turn ends the person is asked to carry it out, as Codex's terminal asks", async () => {
  const { n, cmd, flush, rpcs } = rig();
  n("turn/started", { turn: { id: "turn-1" } });
  n("item/plan/delta", { itemId: "p1", delta: "# Go Hello" });
  n("item/completed", { item: { type: "plan", id: "p1", text: "# Go Hello World\n\n- Create `main.go`.\n" } });
  let s = flush();
  const said = s.entries.filter((e) => e.kind.case === "agent").at(-1);
  assert.ok(said?.kind.case === "agent");
  assert.equal(said.kind.value.blocks[0]?.text, "# Go Hello World\n\n- Create `main.go`.");
  assert.equal(s.requests.length, 0);
  n("turn/completed", { turn: { id: "turn-1", status: "completed" } });
  s = flush();
  const r = s.requests[0];
  assert.ok(r?.kind.case === "planReview");
  assert.deepEqual([r.title, r.kind.value.plan, r.kind.value.takesReply, r.kind.value.options.map((o) => o.label)], ["Implement this plan?", "# Go Hello World\n\n- Create `main.go`.", true, ["Yes, implement this plan", "Yes, clear context and implement", "No, stay in Plan mode"]]);
  assert.equal((await cmd({ case: "answer", value: { requestId: r.id, revision: r.revision, optionId: "implement" } })).body.case, "accepted");
  assert.deepEqual(rpcs.at(-1), ["turn/start", { threadId: T, input: [{ type: "text", text: "Implement the plan.", text_elements: [] }], model: "gpt-6.3-astra", effort: "medium", collaborationMode: { mode: "default", settings: { model: "gpt-6.3-astra", reasoning_effort: "medium", developer_instructions: null } } }]);
  assert.equal(flush().requests.length, 0);
});

test("a plan kept planning: words go as a prompt in plan mode; a plan answered at the terminal closes when the next turn starts", async () => {
  const { n, cmd, flush, rpcs } = rig();
  n("turn/started", { turn: { id: "turn-1" } });
  n("item/completed", { item: { type: "plan", id: "p1", text: "A plan" } });
  n("turn/completed", { turn: { id: "turn-1", status: "completed" } });
  let r = flush().requests[0]!;
  assert.equal((await cmd({ case: "answer", value: { requestId: r.id, revision: r.revision, reply: "use Rust instead" } })).body.case, "accepted");
  assert.deepEqual(rpcs.at(-1)?.[1].input, [{ type: "text", text: "use Rust instead", text_elements: [] }]);
  assert.equal(rpcs.at(-1)?.[1].collaborationMode, undefined);
  n("turn/started", { turn: { id: "turn-2" } });
  n("item/completed", { item: { type: "plan", id: "p2", text: "Another plan" } });
  n("turn/completed", { turn: { id: "turn-2", status: "completed" } });
  r = flush().requests[0]!;
  assert.equal(r.kind.case, "planReview");
  n("turn/started", { turn: { id: "turn-3" } });
  const s = flush();
  assert.equal(s.requests.length, 0);
  assert.equal(rpcs.length, 1);
});

test("Codex's checklist is the session's plan, as it stands", () => {
  const { n, flush } = rig();
  n("turn/plan/updated", { turnId: "turn-1", explanation: null, plan: [{ step: "Read", status: "completed" }, { step: "Fix", status: "inProgress" }, { step: "Test", status: "pending" }] });
  const plans = flush().live?.plans ?? [];
  assert.deepEqual(plans.map((p) => p.steps.map((x) => [x.text, x.status])), [[["Read", 3], ["Fix", 2], ["Test", 1]]]);
});

test("a plan the latest turn ended on is offered again when the bridge comes; an older one is not", () => {
  const { flush } = rig([
    { id: "turn-1", status: "completed", items: [{ type: "plan", id: "p0", text: "Old plan" }] },
    { id: "turn-2", status: "completed", items: [{ type: "userMessage", id: "u1", content: [{ type: "text", text: "plan it" }] }, { type: "plan", id: "p1", text: "# The plan" }] },
  ]);
  const s = flush();
  assert.deepEqual(s.requests.map((r) => [r.kind.case, r.kind.case === "planReview" && r.kind.value.plan]), [["planReview", "# The plan"]]);
  assert.equal(s.entries.filter((e) => e.kind.case === "agent").map((e) => e.kind.case === "agent" && e.kind.value.blocks[0]?.text).join("|"), "Old plan|# The plan");
});

test("the session ends when Codex closes, archives or deletes its thread; not for another thread's", () => {
  for (const method of ["thread/closed", "thread/archived", "thread/deleted"]) {
    const { c, n, sent } = rig();
    c.onNotification(method, { threadId: "thr-other" });
    c.model.flush();
    assert.equal(sent.filter((e) => e.body.case === "ended").length, 0, `${method} of another thread`);
    n(method, {});
    c.model.flush();
    assert.equal(sent.filter((e) => e.body.case === "ended").length, 1, method);
  }
});
