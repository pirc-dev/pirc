// Extensions' messages (src/extmessages.ts): told of as pi saves them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { watchMessages, type SavedMessage } from "../src/extmessages.ts";

function manager() {
  const saved: unknown[] = [];
  return {
    saved,
    appendCustomMessageEntry(customType: string, content: unknown, display: boolean) {
      saved.push({ customType, content, display });
      return `e${saved.length}`;
    },
  };
}

test("each shown message is told of once saved; a hidden one is not; a newer load replaces the listener", () => {
  const sm = manager();
  const older: SavedMessage[] = [];
  const newer: SavedMessage[] = [];
  assert.equal(watchMessages(sm, (m) => older.push(m)), "");
  assert.equal(sm.appendCustomMessageEntry("subagent-notify", "reviewer finished", true), "e1");
  assert.equal(sm.appendCustomMessageEntry("plan-state", "hidden", false), "e2");
  assert.equal(watchMessages(sm, (m) => newer.push(m)), "");
  sm.appendCustomMessageEntry("web-search-results", [{ type: "text", text: "3 results" }], true);
  assert.equal(sm.saved.length, 3);
  assert.deepEqual(older.map((m) => [m.id, m.customType, m.content]), [["e1", "subagent-notify", "reviewer finished"]]);
  assert.deepEqual(newer.map((m) => [m.id, m.customType]), [["e3", "web-search-results"]]);
});

test("a listener's error never reaches pi; a manager without the method or frozen is reported", () => {
  const sm = manager();
  watchMessages(sm, () => {
    throw new Error("boom");
  });
  assert.equal(sm.appendCustomMessageEntry("x", "y", true), "e1");
  assert.match(watchMessages({}, () => {}), /only with History/);
  assert.match(watchMessages(Object.freeze(manager()), () => {}), /only with History/);
});
