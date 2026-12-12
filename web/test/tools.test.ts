// A tool call in a few words, and what Copy takes from a run (core/tools.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ToolView } from "../core/model.ts";
import type { ToolItem } from "../core/view.ts";
import { commandOf, rowOf, runMarkdown, testsOf } from "../core/tools.ts";

const call = (name: string, args: unknown, result?: ToolItem["result"]): ToolItem => ({ kind: "tool", id: `${name}-1`, turnId: "t1", at: 0, name, args: JSON.stringify(args), result });

test("a command is its command; its result its exit code and time, or a test runner's count", () => {
  assert.deepEqual(
    rowOf(call("bash", { command: "npm test -- relay" }, { text: " ✓ a\n Tests  42 passed (42)\n Time  41s\n", isError: false, exitCode: 0, durationMs: 41_000 })),
    { kind: "run", what: "npm test -- relay", mono: true, result: "42 passed · 41s", failed: false },
  );
  const failed = rowOf(call("Bash", { command: "npm test" }, { text: "FAIL x\nCommand exited with code 1", isError: true, exitCode: 1, durationMs: 12_000 }));
  assert.equal(failed.result, "failed · exit 1 · 12s");
  assert.equal(failed.failed, true);
  assert.equal(rowOf(call("bash", { command: "ls" }, { text: "a\n", isError: false, exitCode: 0, durationMs: 20 })).result, "exit 0");
  assert.equal(rowOf(call("bash", { command: "sleep 9" })).result, "", "running: no result yet");
});

test("Codex's command is an array, joined", () => {
  assert.equal(commandOf(call("commandExecution", { command: ["git", "status"] })), "git status");
});

test("a read is the file's name and the lines read; from an offset, which lines", () => {
  assert.deepEqual(rowOf(call("read", { path: "src/relay/socket.ts" }, { text: "a\nb\nc\n", isError: false })), { kind: "read", verb: "Read", what: "socket.ts", mono: false, result: "3 lines", failed: false });
  assert.equal(rowOf(call("Read", { file_path: "/x/y.ts", offset: 80 }, { text: "a\nb", isError: false })).result, "lines 80–81");
});

test("a search is its pattern and folder, and its matches or nothing", () => {
  const r = rowOf(call("grep", { pattern: "4409", path: "src/relay" }, { text: "a.ts:1: x\nb.ts:2: y\n", isError: false }));
  assert.equal(`${r.verb} ${r.what} · ${r.result}`, "Searched 4409 in src/relay · 2 matches");
  assert.equal(rowOf(call("Glob", { pattern: "**/*.ts" }, { text: "No files found", isError: false })).result, "nothing found");
  assert.equal(rowOf(call("ls", { path: "src" }, { text: "a\nb\n", isError: false })).verb, "Listed");
});

test("an edit counts its lines added and removed; a write its lines", () => {
  const e = rowOf(call("edit", { path: "src/a.ts" }, { text: "ok", isError: false, diff: "--- a\n+++ b\n@@ -1 +1,2 @@\n-x\n+y\n+z\n" }));
  assert.deepEqual([e.verb, e.what, e.adds, e.dels], ["Edited", "a.ts", 2, 1]);
  const w = rowOf(call("write", { path: "b.md", content: "1\n2\n" }, { text: "ok", isError: false }));
  assert.deepEqual([w.verb, w.adds, w.result], ["Wrote", 2, "2 lines"]);
});

test("a tool not known is its name and main argument", () => {
  assert.deepEqual(rowOf(call("mcp__db__query", { sql: "select 1" }, { text: "1", isError: false })), { kind: "other", verb: "mcp__db__query", what: "select 1", mono: true, result: "", failed: false });
  assert.equal(rowOf(call("WebFetch", { url: "https://example.com/a" }, { text: "x", isError: false })).what, "example.com");
});

test("a test runner's count from its summary, and none without one", () => {
  assert.deepEqual(testsOf("Tests  1 failed | 1 passed (2)\n"), { passed: 1, failed: 1 });
  assert.deepEqual(testsOf("===== 3 failed, 10 passed in 2.1s =====\n"), { passed: 10, failed: 3 });
  assert.deepEqual(testsOf("# tests 6\n# pass 5\n# fail 1\n"), { passed: 5, failed: 1 });
  assert.equal(testsOf("all 3 passed the check\n"), undefined);
});

test("a run as Markdown: each call's command or arguments, its output, a long one cut to its last 40 lines", () => {
  const long = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n");
  const md = runMarkdown([call("bash", { command: "make" }, { text: long, isError: false, exitCode: 0 }), call("grep", { pattern: "x" }, { text: "a:1: x", isError: false })]);
  assert.match(md, /^### make \(exit 0\)\n```\n\$ make\n```\n```\n… 10 lines before\nline 11\n/);
  assert.match(md, /### Searched x \(1 match\)\n```\n\{\n {2}"pattern": "x"\n\}\n```\n```\na:1: x\n```$/);
});

test("what the agent said a call is for: its line, the command under it; Copy all's heading", () => {
  const t = call("Bash", { command: "npm test -- --run relay/", description: "Run the relay tests\nsecond line" }, { text: "ok", isError: false, exitCode: 0 });
  const row = rowOf(t);
  assert.equal(row.said, "Run the relay tests");
  assert.equal(row.what, "npm test -- --run relay/");
  assert.match(runMarkdown([t]), /^### Run the relay tests \(exit 0\)\n```\n\$ npm test -- --run relay\/\n```/);
  assert.equal(rowOf(call("Bash", { command: "ls", description: "  " })).said, undefined);
});

// As the session model describes a call: a tool not known by name takes
// its kind and summary, a cancelled call is not a failure, and an edit's
// lines come from its changes.
test("a call reads as the session model describes it", () => {
  const view = (o: Partial<ToolView>): ToolView => ({ kind: 10, status: 3, summary: "", description: "", added: 0, removed: 0, ...o });
  const grep = rowOf(call("SymbolSearch", { query: "reconnect" }), view({ kind: 5, summary: "reconnect in src/" }));
  assert.equal(grep.kind, "find");
  assert.equal(grep.what, "reconnect in src/");
  const stopped = rowOf({ ...call("Bash", { command: "npm test" }), result: { text: "", isError: true } }, view({ kind: 6, status: 5 }));
  assert.equal(stopped.failed, false);
  assert.equal(stopped.result, "cancelled");
  const write = rowOf(call("MultiEdit", { file_path: "a.ts" }), view({ kind: 2, summary: "a.ts", added: 4, removed: 1, description: "Fix the guard" }));
  assert.equal(write.kind, "edit");
  assert.deepEqual([write.adds, write.dels, write.said], [4, 1, "Fix the guard"]);
});
