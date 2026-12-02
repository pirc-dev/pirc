// A long message from another extension folded to its start (page/src/fold.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import { foldText } from "../page/src/fold.ts";

const result = ["Background task completed: **scout**", "", "Found 3 callers:", "", "- a", "- b", "- c", "", "None checks for 4409.", "", "Session: ~/x.jsonl", "", "Parent action: Read the saved results above."].join("\n");

test("a short message is whole", () => {
  assert.equal(foldText("Background task completed: **scout**\n\nAll good."), undefined);
});

test("a long one: its first lines, not ending on a blank, and how many more", () => {
  const f = foldText(result)!;
  assert.equal(f.head, ["Background task completed: **scout**", "", "Found 3 callers:", "", "- a", "- b"].join("\n"));
  assert.equal(f.more, 4);
});

test("never cut inside a code block", () => {
  const f = foldText(["Ran it:", "```", ...Array.from({ length: 12 }, (_, i) => `line ${i}`), "```", "Done."].join("\n"))!;
  assert.equal(f.head, "Ran it:");
});
