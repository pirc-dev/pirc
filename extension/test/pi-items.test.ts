// pi's entries as the session model's items: through convert.ts's items,
// a tool call and its result as one item, orders by the recipe.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import { historyItems } from "../src/convert.ts";
import { orderOf } from "../src/model/session.ts";
import { cutText, modelItems, TEXT_MAX } from "../src/pi/items.ts";

const usage = { input: 3, output: 4, cacheRead: 1, cacheWrite: 2, totalTokens: 7, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 } };
const T = "2026-12-10T12:00:00.000Z";
const ms = Date.parse(T);
const msg = (id: string, message: object, timestamp = T): SessionEntry => ({ type: "message", id, parentId: null, timestamp, message } as SessionEntry);

test("a turn: the prompt, the reply, its tool call merged with the result, in order", () => {
  const branch = [
    msg("u1", { role: "user", content: "list it", timestamp: 0 }),
    msg("a1", { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Listing." }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls -l" } }], api: "x", provider: "p", model: "m", usage, stopReason: "toolUse", timestamp: 0 }),
    msg("r1", { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "a\nb" }], isError: false, timestamp: 0 }, "2026-12-10T12:00:01.000Z"),
    msg("a2", { role: "assistant", content: [{ type: "text", text: "Done." }], api: "x", provider: "p", model: "m", usage, stopReason: "stop", timestamp: 0 }, "2026-12-10T12:00:02.000Z"),
  ];
  const items = modelItems(historyItems(branch));
  assert.deepEqual(items.map((i) => [i.id, i.kind.case, i.turnId]), [["u1", "user", "u1"], ["a1", "agent", "u1"], ["c1", "tool", "u1"], ["a2", "agent", "u1"]]);
  assert.deepEqual(items.map((i) => i.order), [orderOf(ms, 0), orderOf(ms, 1), orderOf(ms, 2), orderOf(ms + 2000, 0)]);
  const a = items[1];
  assert.ok(a.kind.case === "agent");
  assert.deepEqual(a.kind.value.blocks.map((b) => [b.kind, b.text]), [[2, "hmm"], [1, "Listing."]]);
  assert.deepEqual([a.kind.value.stopReason, a.kind.value.model, a.kind.value.usage?.cost], [2, "p/m", 0.25]);
  const t = items[2];
  assert.ok(t.kind.case === "tool");
  assert.deepEqual([t.kind.value.status, t.kind.value.kind, t.kind.value.summary, t.kind.value.output], [3, 6, "ls -l", "a\nb"]);
});

test("a call with no result is pending, or running when pi runs it", () => {
  const branch = [msg("a1", { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "x.ts" } }], api: "x", provider: "p", model: "m", usage, stopReason: "toolUse", timestamp: 0 })];
  const [, t] = modelItems(historyItems(branch), new Set(["c1"]));
  assert.ok(t.kind.case === "tool");
  assert.deepEqual([t.kind.value.status, t.kind.value.kind, t.kind.value.paths], [2, 1, ["x.ts"]]);
});

test("a compaction is a Compacted item; text is cut at 64 KiB in UTF-8 bytes, never inside a character", () => {
  const branch = [{ type: "compaction", id: "c", parentId: null, timestamp: T, summary: "short", firstKeptEntryId: "u2", tokensBefore: 99 } as SessionEntry];
  const [c] = modelItems(historyItems(branch));
  assert.ok(c.kind.case === "compacted" && c.kind.value.tokensBefore === 99n);
  const [s, cut] = cutText("é".repeat(40_000));
  assert.equal(cut, true);
  assert.ok(new TextEncoder().encode(s).length <= TEXT_MAX);
  assert.equal(s, "é".repeat(TEXT_MAX / 2));
  assert.deepEqual(cutText("short"), ["short", false]);
});

test("Fable review round 3: a changed line that begins -- or ++ counts", async () => {
  const { diffCounts } = await import("../src/pi/items.ts");
  assert.deepEqual(diffCounts("--- a\n+++ b\n@@ -1,2 +1,2 @@\n--x\n-y\n++x\n+y"), { added: 2, removed: 2 });
});
