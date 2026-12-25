// Where Activity puts each session (page/src/activity.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import { doingSaid, failure, need } from "../page/src/activity.ts";
import type { SessionView } from "../core/view.ts";
import type { SessionModel } from "../core/model.ts";

const base = { id: "s", sessionId: "s", hostLabel: "h", hostname: "h", name: "", cwd: "/", working: false, compacting: false, piVersion: "", extensionVersion: "" } as SessionView;
const model = (o: Partial<SessionModel>) => ({ status: 1, waitingFor: 0, waitingText: "", stopReason: 1, error: "", ...o }) as SessionModel;

test("a question comes first, even while the turn works or when read", () => {
  assert.equal(need({ ...base, working: true, questions: [{ id: "q", kind: "confirm", title: "Go?", answerable: true, askedAt: 1 }] }, false), "asking");
  assert.equal(need({ ...base, sessionModel: model({ status: 3, waitingFor: 1 }) }, false), "asking");
});

test("working, then a failed turn or a finished one only while unread; read, quiet", () => {
  assert.equal(need({ ...base, working: true }, true), "working");
  assert.equal(need({ ...base, compacting: true }, false), "working");
  const failed = { ...base, sessionModel: model({ stopReason: 3, error: "Repository is locked" }) };
  assert.equal(need(failed, true), "failed");
  assert.equal(need(failed, false), undefined);
  assert.equal(need({ ...base, sessionModel: model({ stopReason: 1 }) }, true), "done");
  assert.equal(need(base, false), undefined);
});

test("the failure's words: the agent's error, else the notice's; pi's from its notice", () => {
  assert.equal(failure({ ...base, sessionModel: model({ stopReason: 3, error: "Repository is locked" }) }), "Repository is locked");
  assert.equal(failure({ ...base, sessionModel: model({ stopReason: 3 }), notice: { number: 1, kind: "failed", text: "529 overloaded" } }), "529 overloaded");
  assert.equal(failure({ ...base, sessionModel: model({ stopReason: 3 }) }), "");
  assert.equal(failure({ ...base, sessionModel: model({ stopReason: 2 }), notice: { number: 1, kind: "failed", text: "old" } }), undefined);
  assert.equal(failure({ ...base, notice: { number: 1, kind: "failed", text: "No API key" } }), "No API key");
  assert.equal(failure({ ...base, working: true, notice: { number: 1, kind: "failed", text: "x" } }), undefined);
  assert.equal(failure({ ...base, notice: { number: 2, kind: "finished", text: "" } }), undefined);
});

test("what a working session does, in a line: a command after $, a file changed after ✎, the rest as said", () => {
  assert.equal(doingSaid({ kind: 6, summary: "npm test -- relay" }), "$ npm test -- relay");
  assert.equal(doingSaid({ kind: 2, summary: "posts/sleepy-sockets.md" }), "✎ posts/sleepy-sockets.md");
  assert.equal(doingSaid({ kind: 1, summary: "relay/socket.go" }), "relay/socket.go");
});
