// pi's shutdown reasons as the session model's Ended (host.ts, endedOf).
import assert from "node:assert/strict";
import { test } from "node:test";

import { endedOf } from "../src/host.ts";

test("a new session is a clear, a resume a resume, a fork or clone a fork; the next session named by its file", () => {
  const file = "/s/2026-12-13T10-00-00-000Z_01a270fa-c645-7144-bae9-d218b65f02c0.jsonl";
  assert.deepEqual(endedOf("new", file), { reason: 2, replacedBy: "01a270fa-c645-7144-bae9-d218b65f02c0" });
  assert.deepEqual(endedOf("resume", file), { reason: 3, replacedBy: "01a270fa-c645-7144-bae9-d218b65f02c0" });
  assert.deepEqual(endedOf("fork", file), { reason: 6, replacedBy: "01a270fa-c645-7144-bae9-d218b65f02c0" });
  assert.deepEqual(endedOf("quit"), { reason: 1, replacedBy: "" });
});
