// A session's context and cost in words (page/src/usage.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import { spendText, tokensText, usageSaid } from "../page/src/usage.ts";

test("the header names the context, not a bare percentage", () => {
  assert.equal(spendText({ cost: 1.84, contextTokens: 122_000, contextWindow: 200_000 }), "61% context · $1.84");
  assert.equal(spendText({ cost: 0.001, contextTokens: 100, contextWindow: 200_000 }), "<1% context · <$0.01");
  assert.equal(spendText({ cost: 0, contextWindow: 200_000 }), "$0.00");
  assert.equal(spendText({ cost: 1.84, contextTokens: 122_000, contextWindow: 200_000 }, true), "61% · $1.84");
});

test("said: the context used and the cost so far, or why the context is unknown", () => {
  assert.equal(usageSaid({ cost: 3.92, contextTokens: 154_000, contextWindow: 200_000 }), "Context 77% used · $3.92 so far");
  assert.equal(usageSaid({ cost: 0.5, contextWindow: 200_000 }), "Context unknown until the next reply · $0.50 so far");
  assert.equal(usageSaid({ cost: 0.5, contextWindow: 0 }), "Context unknown · $0.50 so far");
});

test("tokens short", () => {
  assert.deepEqual([950, 12_400, 200_000, 1_048_576, 12_000_000].map(tokensText), ["950", "12k", "200k", "1M", "12M"]);
  assert.equal(tokensText(1_500_000), "1.5M");
});
