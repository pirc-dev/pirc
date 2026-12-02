// The page's title in the browser's tab (page/src/title.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import { pageTitle, waiting } from "../page/src/title.ts";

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
