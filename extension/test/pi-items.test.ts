// pi's entries as the session model's log: through convert.ts's items, each
// of pi's entries by its own id, a reply's calls as entries of their own
// after it, each linked to the one before.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import { historyItems } from "../src/convert.ts";
import { callEntryId, cutText, modelEntries, tailText, TEXT_MAX } from "../src/pi/items.ts";

const usage = { input: 3, output: 4, cacheRead: 1, cacheWrite: 2, totalTokens: 7, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 } };
const T = "2026-12-10T12:00:00.000Z";
const ms = Date.parse(T);
const msg = (id: string, message: object, timestamp = T): SessionEntry => ({ type: "message", id, parentId: null, timestamp, message } as SessionEntry);

test("a turn: the prompt, the reply, its calls after it, their results pointing at them, each linked to the one before", () => {
  const branch = [
    msg("u1", { role: "user", content: "list it", timestamp: 0 }),
    msg("a1", { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Listing." }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls -l" } }, { type: "toolCall", id: "c2", name: "read", arguments: { path: "x.ts" } }], api: "x", provider: "p", model: "m", usage, stopReason: "toolUse", timestamp: 0 }),
    msg("r1", { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "a\nb" }], isError: false, timestamp: 0 }, "2026-12-10T12:00:01.000Z"),
    msg("r2", { role: "toolResult", toolCallId: "c2", toolName: "read", content: [{ type: "text", text: "no" }], isError: true, timestamp: 0 }, "2026-12-10T12:00:01.000Z"),
    msg("a2", { role: "assistant", content: [{ type: "text", text: "Done." }], api: "x", provider: "p", model: "m", usage, stopReason: "stop", timestamp: 0 }, "2026-12-10T12:00:02.000Z"),
  ];
  const es = modelEntries(historyItems(branch));
  const c1 = callEntryId("a1", "c1");
  const c2 = callEntryId("a1", "c2");
  assert.equal(c1, "a1#c1");
  assert.deepEqual(es.map((e) => [e.id, e.parent, e.kind.case, e.turnId]), [
    ["u1", "", "user", "u1"],
    ["a1", "u1", "agent", "u1"],
    [c1, "a1", "call", "u1"],
    [c2, c1, "call", "u1"],
    ["r1", c2, "result", "u1"],
    ["r2", "r1", "result", "u1"],
    ["a2", "r2", "agent", "u1"],
  ]);
  assert.equal(es[0]!.at, BigInt(ms));
  const a = es[1]!;
  assert.ok(a.kind.case === "agent");
  assert.deepEqual(a.kind.value.blocks.map((b) => [b.kind, b.text]), [[2, "hmm"], [1, "Listing."]]);
  assert.deepEqual([a.kind.value.stopReason, a.kind.value.model, a.kind.value.usage?.cost], [2, "p/m", 0.25]);
  const call = es[2]!;
  assert.ok(call.kind.case === "call");
  assert.deepEqual([call.kind.value.name, call.kind.value.kind, call.kind.value.summary], ["bash", 6, "ls -l"]);
  const read = es[3]!;
  assert.ok(read.kind.case === "call");
  assert.deepEqual([read.kind.value.kind, read.kind.value.paths], [1, ["x.ts"]]);
  const r1 = es[4]!;
  assert.ok(r1.kind.case === "result");
  assert.deepEqual([r1.kind.value.callId, r1.kind.value.status, r1.kind.value.output], [c1, 3, "a\nb"]);
  const r2 = es[5]!;
  assert.ok(r2.kind.case === "result");
  assert.deepEqual([r2.kind.value.callId, r2.kind.value.status], [c2, 4]);
});

test("the same branch gives the same log; the first entry links to the parent given; unsaved items are left out", () => {
  const branch = [msg("u1", { role: "user", content: "hi", timestamp: 0 }), msg("a1", { role: "assistant", content: [{ type: "text", text: "yo" }], api: "x", provider: "p", model: "m", usage, stopReason: "stop", timestamp: 0 })];
  assert.deepEqual(modelEntries(historyItems(branch)), modelEntries(historyItems(branch)));
  const items = historyItems(branch);
  const es = modelEntries([{ ...items[0]!, entryId: "" }, items[1]!], "p0");
  assert.deepEqual(es.map((e) => [e.id, e.parent]), [["a1", "p0"]]);
});

test("a compaction is a Compacted entry, its first kept entry as given; text is cut at 64 KiB in UTF-8 bytes, never inside a character", () => {
  const branch = [
    msg("u2", { role: "user", content: "kept", timestamp: 0 }),
    { type: "compaction", id: "c", parentId: null, timestamp: T, summary: "short", firstKeptEntryId: "u2", tokensBefore: 99 } as SessionEntry,
  ];
  const [, c] = modelEntries(historyItems(branch), "", (id) => (id === "c" ? "u2" : ""));
  assert.ok(c!.kind.case === "compacted");
  assert.deepEqual([c!.kind.value.tokensBefore, c!.kind.value.firstKept, c!.parent], [99n, "u2", "u2"]);
  const [s, cut] = cutText("é".repeat(40_000));
  assert.equal(cut, true);
  assert.ok(new TextEncoder().encode(s).length <= TEXT_MAX);
  assert.equal(s, "é".repeat(TEXT_MAX / 2));
  assert.deepEqual(cutText("short"), ["short", false]);
});

test("a compaction's first kept entry, when it is a reply with only calls, is still the reply's entry", () => {
  const branch = [
    msg("a0", { role: "assistant", content: [{ type: "toolCall", id: "c9", name: "bash", arguments: { command: "x" } }], api: "x", provider: "p", model: "m", usage, stopReason: "toolUse", timestamp: 0 }),
    { type: "compaction", id: "k", parentId: null, timestamp: T, summary: "s", firstKeptEntryId: "a0", tokensBefore: 1 } as SessionEntry,
  ];
  const es = modelEntries(historyItems(branch), "", () => "a0");
  const k = es.at(-1)!;
  assert.ok(k.kind.case === "compacted");
  assert.equal(k.kind.value.firstKept, "a0");
});

test("tailText keeps the end, at most so many UTF-8 bytes, never inside a character", () => {
  assert.deepEqual(tailText("short", 16), ["short", false]);
  const [t, cut] = tailText("a" + "é".repeat(10), 7);
  assert.equal(cut, true);
  assert.equal(t, "ééé");
  const [p] = tailText("x" + "😀".repeat(5), 9);
  assert.equal(p, "😀😀");
});

test("Fable review round 3: a changed line that begins -- or ++ counts", async () => {
  const { diffCounts } = await import("../src/pi/items.ts");
  assert.deepEqual(diffCounts("--- a\n+++ b\n@@ -1,2 +1,2 @@\n--x\n-y\n++x\n+y"), { added: 2, removed: 2 });
});
