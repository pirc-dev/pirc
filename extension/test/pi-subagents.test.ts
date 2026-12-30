// pi-subagents' subagents and workflow runs as a pi session's children: its
// events on pi's bus, as its docs/rpc.md says it sends them, read into
// tasks; clients' Stop and messages sent back as its requests.
import { create } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyState, reduce, SessionCommandSchema, type SessionEvent } from "@pirc/protocol/session";

import { Live } from "../src/live.ts";
import { GONE } from "../src/model/session.ts";
import { PiModel } from "../src/pi/model.ts";
import { Subagents } from "../src/pi/subagents.ts";
import { FakePi, FakeSink } from "./fake-pi.ts";

// pi's event bus: synchronous, as pi's is.
class FakeBus {
  private handlers = new Map<string, Set<(d: unknown) => void>>();
  sent: { channel: string; data: any }[] = [];
  on(channel: string, h: (d: unknown) => void) {
    let set = this.handlers.get(channel);
    if (!set) this.handlers.set(channel, (set = new Set()));
    set.add(h);
    return () => void set.delete(h);
  }
  emit(channel: string, data: unknown) {
    this.sent.push({ channel, data });
    for (const h of [...(this.handlers.get(channel) ?? [])]) h(data);
  }
}

// pi-subagents' requests, answered as it answers them: as things stand
// when asked, a moment later (its handlers await their answer).
function piSubagents(bus: FakeBus, o: { agents?: unknown[]; workflows?: unknown[]; stop?: (id: string) => unknown; steer?: (id: string, m: string) => unknown } = {}) {
  const reply = (ch: string, d: any, r: unknown) => queueMicrotask(() => bus.emit(`${ch}:reply:${d.requestId}`, r));
  bus.on("subagents:rpc:list", (d) => reply("subagents:rpc:list", d, { success: true, data: { agents: o.agents ?? [] } }));
  bus.on("subagents:rpc:workflow_list", (d) => reply("subagents:rpc:workflow_list", d, { success: true, data: { workflows: o.workflows ?? [] } }));
  bus.on("subagents:rpc:stop", (d: any) => reply("subagents:rpc:stop", d, o.stop?.(d.agentId) ?? { success: true, data: { settled: true } }));
  bus.on("subagents:rpc:steer", (d: any) => reply("subagents:rpc:steer", d, o.steer?.(d.agentId, d.message) ?? { success: true }));
}

const agent = (id: string, o: Record<string, unknown> = {}) => ({ id, type: "Explore", description: `look at ${id}`, status: "running", depth: 1, startedAt: 1000, durationMs: 5, toolUses: 0, ...o });
const workflow = (id: string, o: Record<string, unknown> = {}) => ({ id, name: "review", description: "Review the diff", status: "running", startedAt: 2000, durationMs: 0, agentCount: 0, doneCount: 0, failedCount: 0, totalTokens: 0, totalToolCalls: 0, phaseLabel: "", ...o });

function tracker(bus: FakeBus) {
  let changes = 0;
  const s = new Subagents(() => changes++);
  const stop = s.listen(bus);
  return { s, stop, changes: () => changes };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("a subagent runs from its start to its end; a queued one shows as starting", async () => {
  const bus = new FakeBus();
  const { s } = tracker(bus);
  bus.emit("subagents:started", agent("a1"));
  bus.emit("subagents:created", agent("a2", { status: "queued", description: "", type: "Plan" }));
  assert.deepEqual(s.list().map((k) => [k.id, k.kind, k.title, k.detail, k.status, k.canStop, k.canMessage, k.startedAt]), [
    ["a1", 1, "look at a1", "Explore", 2, true, true, 1000],
    ["a2", 1, "Plan", "Plan", 5, true, true, 1000],
  ]);
  bus.emit("subagents:completed", agent("a1", { status: "completed" }));
  bus.emit("subagents:failed", agent("a2", { status: "stopped" }));
  assert.deepEqual(s.list(), []);
});

test("a workflow run is one task from its start until it settles; its agents and nested ones are not tasks", () => {
  const bus = new FakeBus();
  const { s } = tracker(bus);
  bus.emit("subagents:workflow_started", workflow("wf_1"));
  bus.emit("subagents:started", agent("c1", { workflowId: "wf_1" }));
  bus.emit("subagents:completed", agent("c1", { workflowId: "wf_1", status: "completed" }));
  bus.emit("subagents:started", agent("top"));
  bus.emit("subagents:started", agent("n1", { parentAgentId: "top", depth: 2 }));
  assert.deepEqual(s.list().map((k) => [k.id, k.kind, k.title, k.detail, k.canStop, k.canMessage]), [
    ["wf_1", 4, "Review the diff", "Workflow review", false, false],
    ["top", 1, "look at top", "Explore", true, true],
  ]);
  // Between steps, with no agent of its running, it still runs.
  bus.emit("subagents:workflow_settled", workflow("wf_1", { status: "completed" }));
  assert.deepEqual(s.list().map((k) => k.id), ["top"]);
});

test("spending: each message's cost goes to its task, a nested agent's to its top one, and the model is the task's own", () => {
  const bus = new FakeBus();
  const { s } = tracker(bus);
  bus.emit("subagents:started", agent("top"));
  bus.emit("subagents:started", agent("n1", { parentAgentId: "top" }));
  bus.emit("subagents:started", agent("n2", { parentAgentId: "n1" }));
  bus.emit("subagents:workflow_started", workflow("wf_1"));
  bus.emit("subagents:started", agent("c1", { workflowId: "wf_1" }));
  const used = (id: string, cost: number, o: Record<string, unknown> = {}) => bus.emit("subagents:usage", { id, type: "Explore", description: "", depth: 1, usage: { cost: { total: cost } }, ...o });
  used("top", 0.5, { model: "zai/glm-5.3" });
  used("n1", 0.25, { parentAgentId: "top", model: "zai/other" });
  used("n2", 0.125, { parentAgentId: "n1" });
  used("c1", 1, { workflowId: "wf_1", model: "zai/glm-5.3" });
  assert.deepEqual(s.list().map((k) => [k.id, k.model, k.cost]), [["top", "zai/glm-5.3", 0.875], ["wf_1", "", 1]]);
  // A lifecycle event's usage is the whole tree's, from pi-subagents.
  bus.emit("subagents:steered", agent("top", { usage: { cost: { total: 2 } }, message: "go on" }));
  assert.equal(s.list()[0].cost, 2);
});

test("what runs already is asked for at the start and when pi-subagents is ready again; the session's end clears it", async () => {
  const bus = new FakeBus();
  piSubagents(bus, {
    agents: [agent("old"), agent("done", { status: "completed" }), agent("n", { parentAgentId: "old" }), agent("q", { status: "queued" })],
    workflows: [workflow("wf_run"), workflow("wf_done", { status: "completed" })],
  });
  const { s } = tracker(bus);
  await tick();
  assert.deepEqual(s.list().map((k) => [k.id, k.status]), [["old", 2], ["q", 5], ["wf_run", 2]]);
  bus.emit("subagents:disposed", {});
  assert.deepEqual(s.list(), []);
  bus.emit("subagents:ready", {});
  await tick();
  assert.deepEqual(s.list().map((k) => k.id), ["old", "q", "wf_run"]);
});

test("an answer to what runs passes over a task whose events came after it was asked", async () => {
  const bus = new FakeBus();
  piSubagents(bus, { agents: [agent("old"), agent("kept")], workflows: [workflow("wf_old")] });
  const { s } = tracker(bus);
  // Before the answers come: one ends, one starts, a run settles.
  bus.emit("subagents:completed", agent("old", { status: "completed" }));
  bus.emit("subagents:started", agent("new"));
  bus.emit("subagents:workflow_settled", workflow("wf_old", { status: "completed" }));
  await tick();
  assert.deepEqual(s.list().map((k) => k.id).sort(), ["kept", "new"]);
});

test("without pi-subagents nothing answers, and nothing is shown", async () => {
  const bus = new FakeBus();
  const { s, changes } = tracker(bus);
  await tick();
  assert.deepEqual(s.list(), []);
  assert.equal(changes(), 0);
});

test("stopped listening, its events change nothing", () => {
  const bus = new FakeBus();
  const { s, stop } = tracker(bus);
  stop();
  bus.emit("subagents:started", agent("a1"));
  assert.deepEqual(s.list(), []);
});

test("Stop and a message go to pi-subagents as stop and steer; its refusal is the client's", async () => {
  const bus = new FakeBus();
  const steered: string[] = [];
  piSubagents(bus, {
    stop: (id) => (id === "busy" ? { success: false, error: "Agent is not running" } : undefined),
    steer: (id, m) => void steered.push(`${id}: ${m}`),
  });
  const { s } = tracker(bus);
  bus.emit("subagents:started", agent("a1"));
  bus.emit("subagents:started", agent("busy"));
  bus.emit("subagents:workflow_started", workflow("wf_1"));
  await s.message("a1", "also check the tests");
  assert.deepEqual(steered, ["a1: also check the tests"]);
  await s.stop("a1");
  assert.equal(bus.sent.find((x) => x.channel === "subagents:rpc:stop")?.data.agentId, "a1");
  await assert.rejects(s.stop("busy"), /ended/);
  await assert.rejects(s.stop("wf_1"), /stopped at the computer/);
  await assert.rejects(s.message("gone", "hi"), /ended/);
});

// On the session model, through a real Live over a fake pi.
async function modelSetup(bus: FakeBus, pi = new FakePi()) {
  const sink = new FakeSink();
  const sent: SessionEvent[] = [];
  let model!: PiModel;
  const out = sink.out;
  sink.broadcast = (_l, m) => {
    out.push(m);
    model?.onLive(m);
  };
  const subagents = new Subagents(() => model?.children());
  subagents.listen(bus);
  const live = new Live(pi.api(), pi.ctx(), sink, () => new Uint8Array(32), "i1", "startup", "", { pi: "t", extension: "t" });
  model = new PiModel(live, { sessionId: "s1", emit: (b) => sent.push(...b), children: subagents });
  await model.load();
  const state = () => (model.model.flush(), reduce(emptyState(), sent));
  const cmd = (body: any) => model.command(create(SessionCommandSchema, { idempotencyKey: "", body }), "phone");
  return { model, state, cmd, sent };
}

test("on the session model: tasks are children, there at the start and as they come and go; Stop and messages reach pi-subagents", async () => {
  const bus = new FakeBus();
  const stopped: string[] = [];
  piSubagents(bus, { agents: [agent("early")], stop: (id) => void stopped.push(id) });
  const { state, cmd } = await modelSetup(bus);
  await tick();
  assert.deepEqual(state().children.map((c) => [c.id, c.kind, c.state?.status, c.canStop]), [["early", 1, 2, true]]);
  bus.emit("subagents:workflow_started", workflow("wf_1"));
  bus.emit("subagents:completed", agent("early", { status: "completed", completedAt: 3000 }));
  // An agent that ended stays, ended; a workflow run that runs, as it was.
  assert.deepEqual(state().children.map((c) => [c.id, c.kind, c.title, c.state?.status, c.state?.stopReason, c.canStop, c.canMessage, c.startedAt, c.endedAt]), [
    ["early", 1, "look at early", 1, 1, false, false, 1000n, 3000n],
    ["wf_1", 4, "Review the diff", 2, 0, false, false, 2000n, 0n],
  ]);
  bus.emit("subagents:started", agent("a1"));
  const r = await cmd({ case: "child", value: { childId: "a1", change: 1 } });
  assert.equal(r.body.case, "accepted");
  assert.deepEqual(stopped, ["a1"]);
  const wf = await cmd({ case: "child", value: { childId: "wf_1", change: 1 } });
  assert.equal(wf.body.case, "rejection");
  const gone = await cmd({ case: "child", value: { childId: "nope", change: 2, text: "hi" } });
  assert.equal(gone.body.case, "rejection");
  assert.equal((gone.body.value as any).code, GONE);
  // The session still takes a prompt while they run: nothing here holds it.
  assert.equal(state().info?.state?.status, 1);
});

test("a steer from pi-subagents' own tool carries the id alone: the task keeps its title, type and start", () => {
  const bus = new FakeBus();
  const { s } = tracker(bus);
  bus.emit("subagents:started", agent("a1", { status: "queued" }));
  bus.emit("subagents:steered", { id: "a1", message: "go on" });
  assert.deepEqual(s.list().map((k) => [k.title, k.detail, k.status, k.startedAt]), [["look at a1", "Explore", 5, 1000]]);
});

test("a queued subagent stopped sends no event: it goes once pi-subagents says it stopped; one ended meanwhile is gone", async () => {
  const bus = new FakeBus();
  piSubagents(bus, { stop: (id) => (id === "late" ? { success: false, error: "Agent is not running" } : undefined) });
  const { s } = tracker(bus);
  await tick();
  bus.emit("subagents:created", agent("q", { status: "queued" }));
  bus.emit("subagents:started", agent("late"));
  await s.stop("q");
  await assert.rejects(s.stop("late"), (e: Error) => e.constructor.name === "Gone");
  assert.deepEqual(s.list(), []);
});

test("asked afresh, a task keeps the spending and model counted so far; a nested agent listed before its owner still counts to its task", async () => {
  const bus = new FakeBus();
  // Newest first, as pi-subagents lists them.
  const agents = [agent("n2", { parentAgentId: "n1", startedAt: 3000 }), agent("n1", { parentAgentId: "top", startedAt: 2000 }), agent("top", { startedAt: 1000 })];
  piSubagents(bus, { agents, workflows: [workflow("wf_1")] });
  const { s } = tracker(bus);
  await tick();
  const used = (id: string, cost: number, o: Record<string, unknown> = {}) => bus.emit("subagents:usage", { id, type: "Explore", description: "", depth: 1, usage: { cost: { total: cost } }, ...o });
  used("top", 0.5, { model: "zai/glm-5.3" });
  used("n2", 0.25, { parentAgentId: "n1" });
  used("c1", 1, { workflowId: "wf_1" });
  assert.deepEqual(s.list().map((k) => [k.id, k.model, k.cost]), [["top", "zai/glm-5.3", 0.75], ["wf_1", "", 1]]);
  bus.emit("subagents:ready", {});
  await tick();
  assert.deepEqual(s.list().map((k) => [k.id, k.model, k.cost]), [["top", "zai/glm-5.3", 0.75], ["wf_1", "", 1]]);
});

test("agents that ended in earlier runs come from pi-subagents' records on the branch, the latest of each; one with its file has its log", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "pirc-records-"));
  const file = join(dir, "scout.jsonl");
  const line = (o: object) => JSON.stringify({ timestamp: "2026-12-27T10:00:00.000Z", ...o }) + "\n";
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } };
  writeFileSync(file, [
    line({ type: "session", version: 3, id: "s" }),
    line({ type: "message", id: "u1", parentId: null, message: { role: "user", content: [{ type: "text", text: "map the repo" }], timestamp: 0 } }),
    line({ type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "text", text: "it has three parts" }], provider: "p", model: "m", usage, stopReason: "stop", timestamp: 0 } }),
  ].join(""));
  const pi = new FakePi();
  const record = (data: object) => pi.entries.push({ type: "custom", id: `r${pi.entries.length}`, parentId: null, timestamp: "2026-12-27T10:00:00.000Z", customType: "subagents:record", data } as never);
  record({ id: "scout", type: "Explore", description: "Map the repo", status: "running", startedAt: 1000, sessionFile: file });
  record({ id: "scout", type: "Explore", description: "Map the repo", status: "completed", startedAt: 1000, completedAt: 4000, sessionFile: file, alias: "scout" });
  record({ id: "bad", type: "general-purpose", description: "Fix it", status: "error", error: "no key", startedAt: 2000, completedAt: 2500 });
  // Still marked running, but no agent runs: pi-subagents lost it.
  record({ id: "lost", type: "Explore", description: "Lost", status: "running", startedAt: 3000 });
  const bus = new FakeBus();
  piSubagents(bus);
  const { state, cmd } = await modelSetup(bus, pi);
  await tick();
  for (let i = 0; i < 20 && !state().children.find((c) => c.id === "scout")?.task; i++) await new Promise((r) => setTimeout(r, 5));
  const kids = state().children.map((c) => ({ id: c.id, status: c.state?.status, stop: c.state?.stopReason, error: c.state?.error, ended: c.endedAt, msg: c.canMessage, entries: c.hasEntries, handle: c.handle, task: c.task, result: c.resultEntry }));
  assert.deepEqual(kids, [
    { id: "bad", status: 1, stop: 3, error: "no key", ended: 2500n, msg: false, entries: false, handle: "", task: "", result: "" },
    { id: "scout", status: 1, stop: 1, error: "", ended: 4000n, msg: false, entries: true, handle: "scout", task: "map the repo", result: "scout/a1" },
  ]);
  // Its log, under its id: the task from 4, then the reply that went back.
  const log = state().entries.filter((e) => e.childId === "scout");
  assert.deepEqual(log.map((e) => [e.id, e.parent, e.kind.case]), [["scout/u1", "", "user"], ["scout/a1", "scout/u1", "agent"]]);
  assert.equal((log[0]!.kind.value as any).from, 4);
  assert.equal(state().childLeaves.scout, "scout/a1");
  // It takes no message once ended.
  const r = await cmd({ case: "child", value: { childId: "scout", change: 2, text: "more" } });
  assert.equal(r.body.case, "rejection");
  rmSync(dir, { recursive: true });
});

test("a task whose status says it has ended, before its end event: kept as ended throughout, its end event's details added", () => {
  const bus = new FakeBus();
  const { s } = tracker(bus);
  bus.emit("subagents:started", agent("a1", { description: "Helper two" }));
  bus.emit("subagents:compacted", agent("a1", { status: "completed", description: "Helper two" }));
  assert.deepEqual(s.list(), []);
  assert.deepEqual(s.ended().map((e) => [e.id, e.title, e.outcome]), [["a1", "Helper two", 1]], "ended at once, never neither running nor ended");
  bus.emit("subagents:completed", agent("a1", { status: "completed", description: "Helper two", alias: "general-purpose-2", result: "done it" }));
  assert.deepEqual(s.ended().map((e) => [e.id, e.title, e.handle, e.result]), [["a1", "Helper two", "general-purpose-2", "done it"]]);
});

test("an agent that ends before pi-subagents saves its last record stays, ended, with its log: its record still saying running changes nothing", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "pirc-records-"));
  const file = join(dir, "helper.jsonl");
  const line = (o: object) => JSON.stringify({ timestamp: "2026-12-27T10:00:00.000Z", ...o }) + "\n";
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } };
  writeFileSync(file, [
    line({ type: "session", version: 3, id: "s" }),
    line({ type: "message", id: "u1", parentId: null, message: { role: "user", content: [{ type: "text", text: "find the bug" }], timestamp: 0 } }),
    line({ type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "text", text: "found it" }], provider: "p", model: "m", usage, stopReason: "stop", timestamp: 0 } }),
  ].join(""));
  const pi = new FakePi();
  const record = (data: object) => pi.entries.push({ type: "custom", id: `r${pi.entries.length}`, parentId: null, timestamp: "2026-12-27T10:00:00.000Z", customType: "subagents:record", data } as never);
  const bus = new FakeBus();
  piSubagents(bus);
  const { state, sent } = await modelSetup(bus, pi);
  await tick();
  bus.emit("subagents:started", agent("helper", { sessionFile: file }));
  record({ id: "helper", type: "Explore", description: "look at helper", status: "running", startedAt: 1000, sessionFile: file });
  const logged = async () => {
    for (let i = 0; i < 40 && !state().entries.some((e) => e.childId === "helper"); i++) await new Promise((r) => setTimeout(r, 5));
  };
  await logged();
  assert.equal(state().entries.filter((e) => e.childId === "helper").length, 2, "its log, while it runs");
  // It ends: pi-subagents says so before it saves the record that says so.
  bus.emit("subagents:completed", agent("helper", { status: "completed", completedAt: 3000, sessionFile: file }));
  await tick();
  const kid = () => state().children.find((c) => c.id === "helper");
  assert.equal(kid()?.state?.status, 1, "ended, not gone, while its record still says running");
  assert.equal(state().entries.filter((e) => e.childId === "helper").length, 2, "its log kept");
  record({ id: "helper", type: "Explore", description: "look at helper", status: "completed", startedAt: 1000, completedAt: 3000, sessionFile: file });
  bus.emit("subagents:started", agent("other"));
  await tick();
  assert.equal(kid()?.state?.status, 1);
  assert.equal(state().entries.filter((e) => e.childId === "helper").length, 2);
  assert.ok(!sent.some((e) => e.body.case === "childRemoved" && (e.body.value as any).childId === "helper"), "never removed");
  rmSync(dir, { recursive: true });
});
