import assert from "node:assert/strict";
import { test } from "node:test";

import type { ChildView } from "../core/model.ts";
import type { ChatItem } from "../core/view.ts";
import { boxWords, callOf, childState, splitLog } from "../page/src/tasks.ts";

const child = (o: Partial<ChildView> = {}): ChildView => ({ id: "a1", parentId: "", kind: 1, title: "scout", detail: "", status: 2, stopReason: 0, model: "haiku", canStop: true, canMessage: true, hasEntries: true, ...o });
const user = (id: string, text: string): ChatItem => ({ kind: "user", id, turnId: "", at: 0, text, images: [] });

test("a subagent's state: running for how long, failed, stopped, finished", () => {
  assert.deepEqual(childState(child({ startedAt: 1_000 }), 1_000 + 3 * 60_000), { text: "Running for 3 min", tone: "run" });
  assert.equal(childState(child({ status: 1, stopReason: 3 })).text, "Failed");
  assert.equal(childState(child({ status: 1, stopReason: 2 })).text, "Stopped");
  assert.equal(childState(child({ status: 1, stopReason: 1 })).text, "Finished");
});

test("the box talks to it while it runs, carries it on once ended, and is gone where it cannot", () => {
  assert.equal(boxWords(child(), "scout")?.placeholder, "Message scout");
  assert.equal(boxWords(child({ status: 1, stopReason: 1 }), "scout")?.placeholder, "Ask scout more");
  assert.equal(boxWords(child({ status: 1, stopReason: 1, canMessage: false }), "scout"), undefined);
  assert.equal(callOf(child(), "scout"), "scout");
  assert.equal(callOf(child(), "Explore how the relay closes idle sockets"), "the subagent");
});

test("what the parent asked is the log's first message, unless the log is cut", () => {
  const items = [user("u1", "Find it"), user("u2", "Also this")];
  const whole = splitLog({ items, truncated: false, loading: false });
  assert.equal(whole.asked?.text, "Find it");
  assert.deepEqual(whole.rest?.items.map((x) => x.id), ["u2"]);
  assert.equal(splitLog({ items, truncated: true, loading: false }).asked, undefined);
});
