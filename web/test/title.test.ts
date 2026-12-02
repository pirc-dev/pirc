// The page's title in the browser's tab (page/src/title.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import { pageTitle, waiting, waitingList, waitingSaid } from "../page/src/title.ts";

test("the title says what is open, then PiRC, with how many wait first", () => {
  assert.equal(pageTitle("Reconnect after sleep", 2), "(2) Reconnect after sleep · PiRC");
  assert.equal(pageTitle("Sessions", 0), "Sessions · PiRC");
  assert.equal(pageTitle(undefined, 0), "PiRC");
});

test("waiting counts each session asking or with news once", () => {
  const q = { id: "q" };
  const sessions = [{ id: "a", questions: [q] }, { id: "b" }, { id: "c", questions: [q] }, { id: "d", questions: [] }];
  assert.equal(waiting(sessions, new Set(["b", "c"])), 3);
  assert.equal(waiting(sessions, new Set()), 2);
});

test("the empty pane's list: those asking first, then those with news, each the most recent first", () => {
  const q = { id: "q" };
  const sessions = [
    { id: "old-news", last: { at: 1 } },
    { id: "asks", questions: [q], last: { at: 2 } },
    { id: "new-news", last: { at: 5 } },
    { id: "idle", last: { at: 9 } },
    { id: "asks-later", questions: [q], last: { at: 3 } },
  ];
  assert.deepEqual(waitingList(sessions, new Set(["old-news", "new-news"])).map((s) => s.id), ["asks-later", "asks", "new-news", "old-news"]);
  assert.equal(waitingSaid(1), "1 session is waiting for you");
  assert.equal(waitingSaid(3), "3 sessions are waiting for you");
});
