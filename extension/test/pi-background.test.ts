// Other extensions' background tasks as a pi session's children: the
// background:* contract on pi's bus (pi/background.ts), read into tasks;
// clients' Stop sent back as a request the task's owner answers.
import { create } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyState, reduce, SessionCommandSchema, type SessionEvent } from "@pirc/protocol/session";

import { Live } from "../src/live.ts";
import { GONE, NOT_OFFERED } from "../src/model/session.ts";
import { Background, children, RESYNC_MS, STOP_WAIT_MS, TASKS_MAX } from "../src/pi/background.ts";
import { PiModel } from "../src/pi/model.ts";
import { Subagents } from "../src/pi/subagents.ts";
import { FakePi, FakeSink } from "./fake-pi.ts";

// pi's bus: once its session has shut down, it refuses posts and listeners.
class FakeBus {
  private handlers = new Map<string, Set<(d: unknown) => void>>();
  sent: { channel: string; data: any }[] = [];
  closed = false;
  on(channel: string, h: (d: unknown) => void) {
    if (this.closed) throw new Error("this extension's session has shut down");
    let set = this.handlers.get(channel);
    if (!set) this.handlers.set(channel, (set = new Set()));
    set.add(h);
    return () => void set.delete(h);
  }
  emit(channel: string, data: unknown) {
    if (this.closed) throw new Error("this extension's session has shut down");
    this.sent.push({ channel, data });
    for (const h of [...(this.handlers.get(channel) ?? [])]) h(data);
  }
}

// An extension following the contract: its tasks, sent when asked, and
// its answer to a stop.
function owner(bus: FakeBus, tasks: Record<string, unknown>[], stop: (id: string) => unknown = () => ({ success: true })) {
  bus.on("background:list", () => {
    for (const t of tasks) bus.emit("background:started", t);
  });
  bus.on("background:stop", (d: any) => queueMicrotask(() => bus.emit(`background:stop:reply:${d.requestId}`, stop(d.id))));
}

const task = (id: string, o: Record<string, unknown> = {}) => ({ id, title: `watch ${id}`, detail: "PIDs 10, 11", startedAt: 1000, ...o });

test("a task shows from its start to its end; one already running when listening starts is asked for", () => {
  const bus = new FakeBus();
  owner(bus, [task("x:early")]);
  let changes = 0;
  const b = new Background(() => changes++);
  b.listen(bus);
  b.sessionStarted();
  assert.deepEqual(b.list().map((k) => [k.id, k.kind, k.title, k.detail, k.status, k.canStop, k.canMessage, k.startedAt]), [
    ["bg:x:early", 4, "watch x:early", "PIDs 10, 11", 2, true, false, 1000],
  ]);
  bus.emit("background:started", task("x:2", { title: "Check CI on the PR\nthen report", canStop: false }));
  bus.emit("background:ended", { id: "x:early" });
  assert.deepEqual(b.list().map((k) => [k.id, k.title, k.canStop]), [["bg:x:2", "Check CI on the PR", false]]);
  // The same id again changes it, keeping what it does not say.
  bus.emit("background:started", { id: "x:2", detail: "deadline 21:00" });
  assert.deepEqual(b.list().map((k) => [k.title, k.detail, k.startedAt]), [["Check CI on the PR", "deadline 21:00", 1000]]);
  bus.emit("background:started", { id: "x:2", title: "Check CI again" });
  assert.deepEqual(b.list().map((k) => [k.title, k.detail]), [["Check CI again", "deadline 21:00"]]);
  assert.ok(changes >= 4);
});

test("titles and details are one line, cut to length; nothing without an id", () => {
  const bus = new FakeBus();
  const b = new Background(() => {});
  b.listen(bus);
  bus.emit("background:started", { id: "y:1", title: "a".repeat(500), detail: "b".repeat(500) });
  bus.emit("background:started", { title: "no id" });
  bus.emit("background:started", "junk");
  const [k] = b.list();
  assert.equal(b.list().length, 1);
  assert.equal(k.title.length, 200);
  assert.equal(k.detail.length, 300);
  assert.ok(k.title.endsWith("…"));
});

test("Stop asks the owner; its refusal is the client's, a task it no longer has is gone, silence times out", async (t) => {
  const bus = new FakeBus();
  const answers: Record<string, unknown> = {
    "x:1": { success: true },
    "x:2": { success: false, error: "could not signal it" },
    "x:3": { success: false, ended: true, error: "no such alarm" },
  };
  owner(bus, [], (id) => answers[id]);
  const b = new Background(() => {});
  b.listen(bus);
  for (const id of ["x:1", "x:2", "x:3"]) bus.emit("background:started", task(id));
  bus.emit("background:started", task("x:fixed", { canStop: false }));
  await b.stop("bg:x:1");
  // The task's own id goes to its owner.
  assert.equal(bus.sent.find((x) => x.channel === "background:stop")?.data.id, "x:1");
  await assert.rejects(b.stop("bg:x:2"), /could not signal it/);
  assert.ok(b.list().some((k) => k.id === "bg:x:2"));
  await assert.rejects(b.stop("bg:x:3"), /ended/);
  assert.ok(!b.list().some((k) => k.id === "bg:x:3"));
  await assert.rejects(b.stop("bg:x:fixed"), /at the computer/);
  await assert.rejects(b.stop("nope"), /ended/);
  await assert.rejects(b.stop("x:1"), /ended/);
  await assert.rejects(b.message("bg:x:1", "hi"), /no messages/);
  // Nothing answers.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const quiet = new FakeBus();
  const q = new Background(() => {});
  q.listen(quiet);
  quiet.emit("background:started", task("z:1"));
  const p = q.stop("bg:z:1");
  t.mock.timers.tick(8000);
  await assert.rejects(p, /did not answer/);
});

test("stopped listening, its events change nothing; a /reload keeps the tasks until the session starts, then drops those not sent again", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const bus = new FakeBus();
  const b = new Background(() => {});
  const stop = b.listen(bus);
  bus.emit("background:started", task("x:1"));
  bus.emit("background:started", task("x:2"));
  b.shutdown("reload");
  bus.closed = true;
  stop();
  assert.equal(b.list().length, 2);
  // The next copy listens on a new bus; x:1's owner sends it again once
  // its session starts, x:2's never does.
  const next = new FakeBus();
  b.listen(next);
  assert.equal(b.list().length, 2);
  b.sessionStarted();
  assert.ok(next.sent.some((x) => x.channel === "background:list"));
  next.emit("background:started", task("x:1"));
  t.mock.timers.tick(RESYNC_MS);
  assert.deepEqual(b.list().map((k) => k.id), ["bg:x:1"]);
  // Any other shutdown ends them.
  b.shutdown("quit");
  assert.equal(b.list().length, 0);
});

test("a Stop while pi reloads is refused, never thrown from a timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const bus = new FakeBus();
  const b = new Background(() => {});
  b.listen(bus);
  bus.emit("background:started", task("x:1"));
  // Listening still (shutdown not yet heard), on a bus pi has closed.
  bus.closed = true;
  const p = b.stop("bg:x:1");
  t.mock.timers.tick(STOP_WAIT_MS);
  await assert.rejects(p, /reloading/);
  // After shutdown, the same without asking the bus.
  b.shutdown("reload");
  await assert.rejects(b.stop("bg:x:1"), /reloading/);
});

test("pi-subagents' requests on a closed bus are refused, never thrown from a timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const bus = new FakeBus();
  const subs = new Subagents(() => {});
  subs.listen(bus);
  bus.emit("subagents:started", { id: "a1", type: "Explore", description: "look", status: "running", startedAt: 5 });
  bus.closed = true;
  const p = subs.stop("a1");
  t.mock.timers.tick(60_000);
  await assert.rejects(p, /reloading/);
});

test("at most TASKS_MAX tasks are shown; another arrives as one ends", () => {
  const bus = new FakeBus();
  const b = new Background(() => {});
  b.listen(bus);
  for (let i = 0; i <= TASKS_MAX; i++) bus.emit("background:started", task(`x:${i}`));
  assert.equal(b.list().length, TASKS_MAX);
  bus.emit("background:started", task("x:0", { title: "changed" }));
  assert.equal(b.list()[0].title, "changed");
  bus.emit("background:ended", { id: "x:0" });
  bus.emit("background:started", task(`x:${TASKS_MAX}`));
  assert.ok(b.list().some((k) => k.id === `bg:x:${TASKS_MAX}`));
});

test("children of several sources: each child goes to its own", async () => {
  const bus = new FakeBus();
  owner(bus, []);
  const subs = new Subagents(() => {});
  subs.listen(bus);
  const b = new Background(() => {});
  b.listen(bus);
  bus.emit("subagents:started", { id: "a1", type: "Explore", description: "look", status: "running", startedAt: 5 });
  // A task whose own id is a subagent's: both shown, each Stop to its own.
  bus.emit("background:started", task("a1"));
  const all = children(subs, b);
  assert.deepEqual(all.list().map((k) => k.id), ["a1", "bg:a1"]);
  await all.stop("bg:a1");
  assert.ok(bus.sent.some((x) => x.channel === "background:stop" && x.data.id === "a1"));
  assert.ok(!bus.sent.some((x) => x.channel === "subagents:rpc:stop"));
  await assert.rejects(all.stop("nope"), /ended/);
});

test("on the session model: a task is a child, Stop reaches its owner, and one that cannot stop is refused", async () => {
  const bus = new FakeBus();
  const stopped: string[] = [];
  owner(bus, [task("x:early")], (id) => (stopped.push(id), { success: true }));
  const pi = new FakePi();
  const sink = new FakeSink();
  const sent: SessionEvent[] = [];
  let model!: PiModel;
  const out = sink.out;
  sink.broadcast = (_l, m) => {
    out.push(m);
    model?.onLive(m);
  };
  const b = new Background(() => model?.children());
  b.listen(bus);
  b.sessionStarted();
  const live = new Live(pi.api(), pi.ctx(), sink, () => new Uint8Array(32), "i1", "startup", "", { pi: "t", extension: "t" });
  model = new PiModel(live, { sessionId: "s1", emit: (e) => sent.push(...e), children: children(b) });
  await model.load();
  const state = () => (model.model.flush(), reduce(emptyState(), sent));
  const cmd = (body: any) => model.command(create(SessionCommandSchema, { idempotencyKey: "", body }), "phone");
  assert.deepEqual(state().children.map((c) => [c.id, c.kind, c.title, c.detail, c.canStop, c.canMessage, c.startedAt]), [
    ["bg:x:early", 4, "watch x:early", "PIDs 10, 11", true, false, 1000n],
  ]);
  bus.emit("background:started", task("x:fixed", { canStop: false }));
  const r = await cmd({ case: "child", value: { childId: "bg:x:early", change: 1 } });
  assert.equal(r.body.case, "accepted");
  assert.deepEqual(stopped, ["x:early"]);
  const fixed = await cmd({ case: "child", value: { childId: "bg:x:fixed", change: 1 } });
  assert.equal((fixed.body.value as any).code, NOT_OFFERED);
  const msg = await cmd({ case: "child", value: { childId: "bg:x:fixed", change: 2, text: "hi" } });
  assert.equal((msg.body.value as any).code, NOT_OFFERED);
  bus.emit("background:ended", { id: "x:early" });
  bus.emit("background:ended", { id: "x:fixed" });
  assert.deepEqual(state().children, []);
  const gone = await cmd({ case: "child", value: { childId: "bg:x:early", change: 1 } });
  assert.equal((gone.body.value as any).code, GONE);
});
