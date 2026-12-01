// What a screen reader is told of the sessions list (page/src/listsaid.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import { agoSaid, foldSaid, rowSaid } from "../page/src/listsaid.ts";

const now = Date.UTC(2026, 11, 1, 12);
const min = 60_000;

test("a row says its title first, then status and when, then where, cost and context", () => {
  assert.equal(
    rowSaid({ title: "arm64 runners", status: { on: true }, at: now - 4 * min, now, window: "runners", usage: "Context 77% used · $3.92 so far" }),
    "arm64 runners, Working, 4 minutes ago, runners, Context 77% used · $3.92 so far",
  );
  assert.equal(rowSaid({ title: "sandbox", status: { on: false }, now, window: "~/sandbox", muted: true }), "sandbox, Idle, ~/sandbox, Notifications muted");
  assert.equal(rowSaid({ title: "docs", status: { on: true, asks: true }, at: now, now, where: "laptop · ~/src/site" }), "docs, Asks a question, now, laptop · ~/src/site");
});

test("how long ago in words: minutes and hours spelled out, one without an s", () => {
  assert.equal(agoSaid(now - 1 * min, now), "1 minute ago");
  assert.equal(agoSaid(now - 3 * 60 * min, now), "3 hours ago");
  assert.equal(agoSaid(now - 60 * min, now), "1 hour ago");
});

test("a fold button says the group and its counts, not the verb that replaced them", () => {
  assert.equal(foldSaid("ci", { asking: 0, fresh: 0, working: 1, sessions: 2 }), "ci, 1 working, 2 sessions");
  assert.equal(foldSaid("laptop", { asking: 1, fresh: 2, working: 0, sessions: 4 }), "laptop, 1 asking, 2 new, 4 sessions");
  assert.equal(foldSaid("bench", { asking: 0, fresh: 0, working: 0, sessions: 1 }), "bench, 1 session");
});
