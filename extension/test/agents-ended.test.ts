// node --experimental-transform-types --test extension/test/
import assert from "node:assert/strict";
import { test } from "node:test";

import { historyItems, subagentNotice } from "../src/convert.ts";
import { explainError, PI_UPDATED } from "../src/piupdated.ts";

const XML = "<subagent-notification><task-id>a1</task-id><status>completed</status><result>Found 3</result></subagent-notification>";

test("pi-subagents' notice reaches clients as a line per agent, then the results, never its XML", () => {
  const branch = [{ type: "custom_message", id: "c1", parentId: null, timestamp: new Date(0).toISOString(), customType: "subagent-notification", content: XML, display: true, details: { id: "a1", description: "scout", status: "completed", resultPreview: "Found 3 callers", others: [{ id: "a2", description: "reviewer\nof  auth", status: "error", error: "rate limited", resultPreview: "" }, { id: "a3", description: "linter", status: "stopped", resultPreview: "" }] } }];
  const [item] = historyItems(branch as never);
  assert.equal(item!.body.case, "extensionMessage");
  const v = item!.body.value as { type: string; text: string };
  assert.equal(v.type, "subagent-notification");
  assert.equal(v.text, "✓ scout finished\n✗ reviewer of auth failed\n✗ linter stopped\n\n**scout**\n\nFound 3 callers\n\n**reviewer of auth**\n\nrate limited");
  assert.doesNotMatch(v.text, /</);
});

test("one agent: its line and its result; steered counts as finished; no details keeps the content", () => {
  assert.equal(subagentNotice({ description: "scout", status: "steered", resultPreview: "done\n" }), "✓ scout finished\n\ndone");
  assert.equal(subagentNotice({ description: "", status: "completed", resultPreview: "" }), "✓ An agent finished");
  assert.equal(subagentNotice(undefined), undefined);
  const [item] = historyItems([{ type: "custom_message", id: "c1", parentId: null, timestamp: new Date(0).toISOString(), customType: "other", content: XML, display: true, details: { description: "x", status: "completed" } }] as never);
  assert.equal((item!.body.value as { text: string }).text, XML, "another extension's message as it was");
});

test("a model call that failed on a chunk pi's update renamed says to restart, as pi reported it in a reproduction", () => {
  const real = "Cannot find module '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/anthropic-messages-MLR52AEJ.js' imported from /opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/chunk-NNJPE6BD.js";
  assert.equal(explainError(real), PI_UPDATED);
  // A copy of pi elsewhere, as the reproduction ran it.
  assert.equal(explainError("Cannot find module '/tmp/x/pkg/dist/bundle/chunks/openai-completions-73BOWMU5.js' imported from /tmp/x/pkg/dist/bundle/chunks/chunk-CFLQIQSB.js"), PI_UPDATED);
  // Not pi's own chunks: as given.
  for (const other of ["Cannot find module 'left-pad' imported from /home/a/ext/index.js", "Cannot find module '/a/chunks/x.js' imported from /b/chunks/y.js", "429 rate limited", ""]) assert.equal(explainError(other), other);
});

test("the failed message's error and its notice carry the sentence", async () => {
  const { messageItems } = await import("../src/convert.ts");
  const err = "Cannot find module '/p/dist/bundle/chunks/a-1.js' imported from /p/dist/bundle/chunks/b-2.js";
  const [item] = messageItems({ role: "assistant", content: [], api: "x", provider: "p", model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "error", errorMessage: err, timestamp: 0 } as never, { entryId: "e1", turnId: "t", at: undefined as never });
  assert.equal((item!.body.value as { errorMessage: string }).errorMessage, PI_UPDATED);
});
