// A session's background tasks in words for people (page/src/tasks.ts), as
// the app says them (app/lib/ui/running.dart).
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ChildView } from "../core/model.ts";
import { taskName, tasksLine, taskStatus } from "../page/src/tasks.ts";

const child = (o: Partial<ChildView>): ChildView => ({ id: "x", parentId: "", kind: 3, title: "", detail: "", status: 2, stopReason: 0, model: "", canStop: false, canMessage: false, hasEntries: false, ...o });

test("a background task named for people: its description with a site for an address, a command as its program and argument", () => {
  const monitor = child({ kind: 5, title: "live updates for artifact https://claude.ai/artifact/3f2a9c…", detail: "live updates for artifact https://claude.ai/artifact/3f2a9c1e-77b0" });
  const shell = child({ title: "S=/private/tmp/claude-501/-Users-sz-src…", detail: 'S=/private/tmp/claude-501/-Users-sz-src-soarez/b73c9e86/scratchpad; tail -f "$S/sim.log" | grep --line-buffered TestFlight' });
  const agent = child({ kind: 1, title: "Explore how the relay closes idle sockets", model: "haiku" });
  const gone = child({ title: "Run the app tests", detail: "bash sh/app.sh", status: 1, stopReason: 3 });
  assert.equal(taskName(monitor), "Live updates for artifact on claude.ai");
  assert.equal(taskName(child({ kind: 5, title: "watch deploys at https://ci.example.com/x" })), "Watch deploys at ci.example.com");
  assert.equal(taskName(shell), "tail sim.log");
  assert.equal(taskName(agent), "Explore how the relay closes idle sockets");
  assert.equal(taskName(child({ title: "npm test", detail: "npm test" })), "npm test");
  assert.equal(taskName(child({ kind: 4 })), "Background task");
  assert.equal(taskStatus(agent), "Subagent · haiku · running");
  assert.equal(taskStatus(gone), "Background shell · failed");
  const now = Date.parse("2026-12-12T20:00:00Z");
  assert.equal(taskStatus(child({ startedAt: now - 4 * 86_400_000 - 3_600_000 }), now), "Background shell · running for 4 days");
  assert.equal(taskStatus(child({ kind: 5, startedAt: now - 2 * 3_600_000 - 60_000 }), now), "Monitor · running for 2 h");
  assert.equal(taskStatus(child({ startedAt: now - 5 * 60_000 }), now), "Background shell · running for 5 min");
  assert.equal(taskStatus(child({ startedAt: now - 10_000 }), now), "Background shell · running for under a minute");
  assert.equal(taskStatus(child({ status: 1, stopReason: 3, startedAt: now - 60_000 }), now), "Background shell · failed", "how long only while it runs");
  assert.equal(tasksLine([monitor, shell, agent, gone]), "3 background tasks running · 1 failed");
  assert.equal(tasksLine([gone]), "1 background task failed");
});
