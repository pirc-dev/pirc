// Other extensions' widgets read for showing (page/src/widgetlines.ts),
// with the lines rpiv-todo and pi-subagents draw.
import assert from "node:assert/strict";
import { test } from "node:test";

import { plain, readLine, readWidget } from "../page/src/widgetlines.ts";

const tones = (line: string) => readLine(line).spans.map((s) => `${s.tone}:${s.text}`);

test("a todo list: its heading, and each task's tree, sign and aside apart", () => {
  const w = readWidget(["● Todos (1/3)", "├─ ✓ read the schema", "├─ ◐ write the migration (Writing the migration)", "└─ ○ update the API types"]);
  assert.equal(plain(w.heading!), "● Todos (1/3)");
  assert.deepEqual(w.heading!.spans.map((s) => s.tone), ["accent", "text", "dim"]);
  assert.equal(w.lines.length, 3);
  assert.deepEqual(tones("├─ ✓ read the schema"), ["tree:├─ ", "done:✓", "dim: read the schema"]);
  assert.equal(readLine("├─ ✓ read the schema").done, true);
  assert.deepEqual(tones("├─ ◐ write the migration (Writing the migration)"), ["tree:├─ ", "work:◐", "text: write the migration", "dim: (Writing the migration)"]);
  assert.deepEqual(tones("└─ ○ update the API types"), ["tree:└─ ", "idle:○", "text: update the API types"]);
});

test("running agents: a spinner's frame is working, a detail line's hook is tree", () => {
  const w = readWidget(["● Async agents · background", "├─ ⠹ reviewer · 3 tools", "│    ⎿  reading src/relay.ts", "└─ ✗ tester · failed"]);
  assert.ok(w.heading);
  assert.deepEqual(tones("├─ ⠹ reviewer · 3 tools"), ["tree:├─ ", "work:⠹", "text: reviewer · 3 tools"]);
  assert.deepEqual(tones("│    ⎿  reading src/relay.ts"), ["tree:│    ", "tree:⎿", "text:  reading src/relay.ts"]);
  assert.equal(tones("└─ ✗ tester · failed")[1], "block:✗");
});

test("lines that are not a tree have no heading, and are kept as they are", () => {
  const w = readWidget(["Plan:", "1. read", "2. write"]);
  assert.equal(w.heading, undefined);
  assert.equal(w.lines.length, 3);
  assert.deepEqual(tones("  indented text"), ["text:  ", "text:indented text"]);
  assert.equal(readWidget(["just one line"]).heading, undefined);
});

test("a detail line indented under the last item still hangs from the tree", () => {
  assert.ok(readWidget(["● Async agents · background", "└─ ✓ scout · 2 tools", "     ⎿  found 3 callers"]).heading);
});

test("a spacer line drawn at the end for the terminal goes", () => {
  const w = readWidget(["● Todos (0/1)", "└─ ○ write it", ""]);
  assert.ok(w.heading);
  assert.equal(w.lines.length, 1);
});

test("one running agent: a heading over lines set in under it", () => {
  const w = readWidget(["async subagent · background", "  ⠇ worker · 4 tool uses · 3.6k window", "    ⠼ Step 1/1: worker: Summarize folder files", "      ⎿  active now"]);
  assert.equal(plain(w.heading!), "async subagent · background");
  assert.equal(w.lines.length, 3);
});
