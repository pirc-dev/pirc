// A conversation followed by its session ID, not its process
// (core/conversation.ts): quit and resumed on the computer, it comes back
// in a new process, and a chat open on it, and its row, go with it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { conversationOf, followed, onePerConversation } from "../core/conversation.ts";

const s = (id: string, sessionId: string, startedAt?: number) => ({ id, sessionId, startedAt });

test("a conversation is its computer and the agent's session ID, not its process", () => {
  assert.equal(conversationOf(s("0101010101010101-i2", "s-1")), conversationOf(s("0101010101010101-i9", "s-1")));
  assert.notEqual(conversationOf(s("0101010101010101-i2", "s-1")), conversationOf(s("0202020202020202-i2", "s-1")), "another computer");
  assert.equal(conversationOf(s("0101010101010101-i2", "")), undefined, "an agent that gave no ID");
});

test("an ended chat follows its conversation into the process that resumed it, however much later; another conversation is not followed", () => {
  const was = s("0101010101010101-i2", "s-1", 1000);
  assert.equal(followed(was, [s("0101010101010101-i3", "s-2")]), undefined);
  assert.equal(followed(was, [s("0101010101010101-i3", "s-2"), s("0101010101010101-i9", "s-1", 9_000_000)])?.id, "0101010101010101-i9");
  assert.equal(followed(was, [was]), undefined, "still in its own process");
});

test("two processes on one conversation: one row, the newer, and the chat goes to it", () => {
  const old = s("0101010101010101-i2", "s-1", 1000);
  const fresh = s("0101010101010101-i9", "s-1", 2000);
  const other = s("0101010101010101-i3", "s-2", 500);
  assert.deepEqual(onePerConversation([old, other, fresh]).map((x) => x.id), ["0101010101010101-i3", "0101010101010101-i9"]);
  assert.deepEqual(onePerConversation([fresh, old]).map((x) => x.id), ["0101010101010101-i9"]);
  assert.equal(followed(old, [old, fresh])?.id, "0101010101010101-i9");
  const launcher = s("0101010101010101-l", "");
  assert.deepEqual(onePerConversation([launcher, other]), [launcher, other], "no ID: kept as it is");
});

test("an ended chat follows the session that took its place (a clear that started another process), its own conversation first", () => {
  const was = s("0101010101010101-i2", "s-1", 1000);
  const fresh = { ...s("0101010101010101-i5", "s-7", 2000), replaces: was.id };
  assert.equal(followed(was, [s("0101010101010101-i3", "s-2"), fresh])?.id, fresh.id);
  assert.equal(followed({ ...was, sessionId: "" }, [fresh])?.id, fresh.id, "an agent that gave no ID is followed too");
  assert.equal(followed(was, [{ ...fresh, replaces: "0101010101010101-i4" }]), undefined, "another's replacement is not");
  const resumed = s("0101010101010101-i9", "s-1", 9000);
  assert.equal(followed(was, [fresh, resumed])?.id, resumed.id, "its conversation, resumed, comes first");
});
