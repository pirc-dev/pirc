import assert from "node:assert/strict";
import { test } from "node:test";

import type { ChildView } from "../core/model.ts";
import type { ChatItem } from "../core/view.ts";
import { boxWords, callOf, childName, childState, endedWords, foldWords, splitLog } from "../page/src/tasks.ts";

const child = (o: Partial<ChildView> = {}): ChildView => ({ id: "a1", parentId: "", kind: 1, title: "scout", detail: "", status: 2, stopReason: 0, model: "haiku", canStop: true, canMessage: true, hasEntries: true, ...o });
const user = (id: string, text: string): ChatItem => ({ kind: "user", id, turnId: "", at: 0, text, images: [] });

test("a subagent's state: running for how long, failed, stopped, finished", () => {
  assert.deepEqual(childState(child({ startedAt: 1_000 }), 1_000 + 3 * 60_000), { text: "Running for 3 min", tone: "run" });
  assert.equal(childState(child({ status: 1, stopReason: 3 })).text, "Failed");
  assert.equal(childState(child({ status: 1, stopReason: 2 })).text, "Stopped");
  assert.equal(childState(child({ status: 1, stopReason: 1 })).text, "Finished");
});

test("the box talks to it while it runs and takes messages; once ended a line says how", () => {
  assert.equal(boxWords(child(), "scout")?.placeholder, "Message scout");
  assert.equal(boxWords(child({ status: 1, stopReason: 1 }), "scout"), undefined);
  assert.equal(boxWords(child({ canMessage: false }), "scout"), undefined);
  assert.equal(callOf(child(), "scout"), "scout");
  assert.equal(callOf(child(), "Explore how the relay closes idle sockets"), "the subagent");
  assert.equal(childName(child({ handle: "general-purpose-2", title: "Helper two" })), "Helper two", "the title, over the alias");
  assert.equal(childName(child({ handle: "scout", title: "" })), "scout");
  assert.equal(childName(child({ title: "explore the relay" })), "Explore the relay");
  assert.equal(endedWords(child({ status: 1, stopReason: 1 }), "scout", "pi"), "Scout has finished. Its answer went to pi.");
  assert.equal(endedWords(child({ status: 1, stopReason: 3, error: "rate limited (429)" }), "scout", "pi"), "Scout failed: rate limited (429). pi was told.");
  assert.equal(endedWords(child({ status: 1, stopReason: 2 }), "the subagent", "pi"), "The subagent was stopped. pi was told.");
});

test("what the parent asked: the log's first message, else the child's copy of its task", () => {
  const items = [user("u1", "Find it"), user("u2", "Also this")];
  const whole = splitLog({ items, truncated: false, loading: false });
  assert.equal(whole.asked, "Find it");
  assert.deepEqual(whole.rest?.items.map((x) => x.id), ["u2"]);
  assert.equal(splitLog({ items, earlier: true, truncated: false, loading: false }).asked, undefined);
  const paged = splitLog({ items, earlier: true, truncated: false, loading: false }, "Find it");
  assert.equal(paged.asked, "Find it");
  assert.equal(paged.rest?.items.length, 2, "nothing taken from a log that starts later");
  assert.equal(splitLog(undefined, "Find it").asked, "Find it", "shown while the log comes");
});

test("the fold over ended subagents counts them by how they ended", () => {
  const done = child({ status: 1, stopReason: 1 });
  const stop = child({ status: 1, stopReason: 2 });
  const fail = child({ status: 1, stopReason: 3 });
  assert.equal(foldWords([done, done, fail]), "2 finished · 1 failed");
  assert.equal(foldWords([stop]), "1 stopped");
  assert.equal(foldWords([done, stop, fail]), "1 finished · 1 stopped · 1 failed");
});
