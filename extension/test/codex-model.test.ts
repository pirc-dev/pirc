// A Codex session on the session model, driven by the app server's messages
// as Codex 0.180 sends them.
import { create } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { test } from "node:test";
import { conversation, emptyState, reduce, SessionCommandSchema, type Entry, type SessionEvent, type SessionState } from "@pirc/protocol/session";
import { create as createPlace } from "@bufbuild/protobuf";
import { PlaceSchema, type Place } from "@pirc/protocol";
import { CodexSession, pastOf, type Model } from "../src/codex/model.ts";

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
  assert.deepEqual(set.map((x) => [x.id, x.current]), [["model", "gpt-6.3-astra"], ["effort", "medium"]]);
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

test("a failed turn says why", () => {
  const { n, flush } = rig();
  n("turn/started", { turn: { id: "turn-1" } });
  n("turn/completed", { turn: { id: "turn-1", status: "failed", error: { message: "usage limit reached" } } });
  const s = flush();
  assert.deepEqual([s.info?.state?.stopReason, s.info?.state?.error], [3, "usage limit reached"]);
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
